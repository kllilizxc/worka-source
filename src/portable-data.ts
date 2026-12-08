import { createHash } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import type { NoteExecutableContract } from '@dsh-workbench/runtime/internal';
import { admitRecordValue } from './core/record-budget';
import type { RecordCollectionScope } from './core/record-collection';
import { originWithDevice } from './core/request-origin';
import { NoteDocuments } from './core/note-documents';
import type { CoreStore } from './core/store';
import type { JsonValue, RecordCommitWrite } from './core/types';
import { DESKTOP_EXTENSION, type DesktopExtensionPublication } from './desktop-extension-publication';
import type { DesktopExtensionSource } from './desktop-extensions';
import type { DesktopTemplate } from './desktop-template';
import { contained } from './git-source';
import { declaredHostRequirements } from './host-requirements';
import { activeExecutableContract } from './note-capabilities';
import { validateModelData } from './note-config';
import type { NoteFileHost } from './note-files';
import { parseNotePublication, publicationFileAliases } from './note-publication';
import { sourceReceiptCapabilities } from './published-note-source';

export const PORTABLE_DATA_DIR = 'portable-data';
export const PORTABLE_DATA_MANIFEST = `${PORTABLE_DATA_DIR}/manifest.json`;
export const PORTABLE_NOTE_REF_PREFIX = '$workaNoteKey:';
const NOTE_FILE_REF_PATTERN = /note-file:[a-f0-9]{64}/g;
const PORTABLE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** Payloads are collected from live records, even when an old project lists them as author files. */
export function desktopAuthorFiles(paths: readonly string[]): string[] {
  return paths.filter(path => {
    const [root] = path.split('/', 1);
    return root !== 'note-files' && root !== PORTABLE_DATA_DIR;
  });
}

export interface PortableNoteFileSpec {
  id: string;
  requestId: string;
  name: string;
  mime: string;
  size: number;
  sha256: string;
  path: string;
}

export interface PortableDataManifest {
  schemaVersion: 1;
  notes?: Record<string, { files?: PortableNoteFileSpec[] }>;
  extensions?: string[];
  extensionRecords?: string[];
}

export interface PortableArchiveSnapshot {
  noteDocuments: Map<string, Record<string, Record<string, JsonValue>>>;
  noteFiles: Map<string, PortableNoteFileSpec[]>;
  extensionContent: Map<string, JsonValue>;
  extensionRecords: Map<string, Record<string, Record<string, JsonValue>>>;
}

export function safePortableSegment(key: string): string {
  if (!PORTABLE_SEGMENT.test(key) || key.includes('..')) {
    throw new Error(`无效便携数据文件名标识：${key}`);
  }
  return key;
}

function collectFileTokens(str: string, out?: Set<string>) {
  if (!out || !str.includes('note-file:')) return;
  for (const match of str.matchAll(NOTE_FILE_REF_PATTERN)) out.add(match[0]);
}

/**
 * Single-pass serializer over JSON keys and values:
 * - replaces sibling note IDs with `$workaNoteKey:<key>`
 * - collects referenced `note-file:<hex64>` identities
 */
export function tokenizePortablePayload(
  value: JsonValue,
  noteIdToKey: ReadonlyMap<string, string>,
  fileRefsOut?: Set<string>,
): { value: JsonValue; changed: boolean } {
  if (typeof value === 'string') {
    collectFileTokens(value, fileRefsOut);
    const key = noteIdToKey.get(value);
    return key !== undefined ? { value: `${PORTABLE_NOTE_REF_PREFIX}${key}`, changed: true } : { value, changed: false };
  }
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map(item => {
      const res = tokenizePortablePayload(item, noteIdToKey, fileRefsOut);
      if (res.changed) changed = true;
      return res.value;
    });
    return { value: changed ? next : value, changed };
  }
  if (value && typeof value === 'object') {
    let changed = false;
    const out: Record<string, JsonValue> = {};
    for (const [k, v] of Object.entries(value)) {
      collectFileTokens(k, fileRefsOut);
      const mappedKey = noteIdToKey.get(k);
      const finalKey = mappedKey !== undefined ? `${PORTABLE_NOTE_REF_PREFIX}${mappedKey}` : k;
      if (finalKey !== k) changed = true;
      const res = tokenizePortablePayload(v as JsonValue, noteIdToKey, fileRefsOut);
      if (res.changed) changed = true;
      out[finalKey] = res.value;
    }
    return { value: changed ? out : value, changed };
  }
  return { value, changed: false };
}

function rewriteSingleString(
  raw: string,
  noteKeyToId: ReadonlyMap<string, string>,
  fileIdMap?: ReadonlyMap<string, string>,
): { value: string; changed: boolean } {
  if (raw.startsWith(PORTABLE_NOTE_REF_PREFIX)) {
    const targetKey = raw.slice(PORTABLE_NOTE_REF_PREFIX.length);
    const resolvedId = noteKeyToId.get(targetKey);
    if (resolvedId !== undefined) return { value: resolvedId, changed: resolvedId !== raw };
  }
  if (fileIdMap?.size) {
    const exact = fileIdMap.get(raw);
    if (exact !== undefined) return { value: exact, changed: exact !== raw };
    if (raw.includes('note-file:')) {
      let changed = false;
      const replaced = raw.replace(NOTE_FILE_REF_PATTERN, token => {
        const mapped = fileIdMap.get(token);
        if (mapped !== undefined && mapped !== token) {
          changed = true;
          return mapped;
        }
        return token;
      });
      if (changed) return { value: replaced, changed: true };
    }
  }
  return { value: raw, changed: false };
}

/**
 * Single-pass resolver over JSON keys and values:
 * - resolves `$workaNoteKey:<key>` to imported target `noteId`
 * - rewrites `note-file:` identities to newly minted target owner references
 */
export function resolvePortablePayload(
  value: JsonValue,
  noteKeyToId: ReadonlyMap<string, string>,
  fileIdMap?: ReadonlyMap<string, string>,
): { value: JsonValue; changed: boolean } {
  if (typeof value === 'string') {
    return rewriteSingleString(value, noteKeyToId, fileIdMap);
  }
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map(item => {
      const res = resolvePortablePayload(item, noteKeyToId, fileIdMap);
      if (res.changed) changed = true;
      return res.value;
    });
    return { value: changed ? next : value, changed };
  }
  if (value && typeof value === 'object') {
    let changed = false;
    const out: Record<string, JsonValue> = {};
    for (const [k, v] of Object.entries(value)) {
      const keyRes = rewriteSingleString(k, noteKeyToId, fileIdMap);
      if (keyRes.changed) changed = true;
      const valRes = resolvePortablePayload(v as JsonValue, noteKeyToId, fileIdMap);
      if (valRes.changed) changed = true;
      out[keyRes.value] = valRes.value;
    }
    return { value: changed ? out : value, changed };
  }
  return { value, changed: false };
}

/**
 * Deterministic schema-driven config export:
 * - `bindings`: `note` bindings tokenize to `$workaNoteKey:<key>` (even on template-only exports);
 *   `path`, `secret`, and `service` bindings are machine/host-owned and never exported.
 * - `config`: when `includeData` is true and `config.scope !== 'local'`, exports only fields
 *   explicitly declared in `config.schema.properties` that are neither bindings nor `config.localFields`.
 */
export function extractPortableNoteConfig(
  liveConfig: Record<string, JsonValue> | undefined,
  authoredInitialConfig: Record<string, JsonValue> | undefined,
  contract: NoteExecutableContract | undefined,
  noteIdToKey: ReadonlyMap<string, string>,
  includeData: boolean,
  fileRefsOut?: Set<string>,
): Record<string, JsonValue> | undefined {
  if (!liveConfig || typeof liveConfig !== 'object' || Array.isArray(liveConfig)) {
    if (authoredInitialConfig) {
      tokenizePortablePayload(authoredInitialConfig as unknown as JsonValue, noteIdToKey, fileRefsOut);
    }
    return authoredInitialConfig;
  }
  const declaredBindings = contract?.model?.bindings ?? {};
  const configDef = contract?.model?.config;
  const schemaProps = configDef?.schema && typeof configDef.schema === 'object' && !Array.isArray(configDef.schema)
    && configDef.schema.properties && typeof configDef.schema.properties === 'object' && !Array.isArray(configDef.schema.properties)
    ? configDef.schema.properties as Record<string, unknown>
    : undefined;
  const localFields = new Set(configDef?.localFields ?? []);
  const configIsLocal = configDef?.scope === 'local';

  const portablePatch: Record<string, JsonValue> = {};
  for (const [field, rawVal] of Object.entries(liveConfig)) {
    if (field === 'connections' || rawVal === undefined) continue;
    const bindingDef = Object.hasOwn(declaredBindings, field) ? declaredBindings[field] : undefined;
    if (bindingDef) {
      if (bindingDef.kind === 'note') {
        const tokenized = tokenizePortablePayload(rawVal, noteIdToKey, fileRefsOut);
        if (tokenized.changed) portablePatch[field] = tokenized.value;
      }
      continue;
    }
    if (!includeData || configIsLocal || localFields.has(field)) continue;
    if (!schemaProps || !Object.hasOwn(schemaProps, field)) continue;
    portablePatch[field] = tokenizePortablePayload(rawVal, noteIdToKey, fileRefsOut).value;
  }

  if (!Object.keys(portablePatch).length) {
    if (authoredInitialConfig) {
      tokenizePortablePayload(authoredInitialConfig as unknown as JsonValue, noteIdToKey, fileRefsOut);
    }
    return authoredInitialConfig;
  }

  const merged: Record<string, JsonValue> = { ...(authoredInitialConfig ?? {}), ...portablePatch };
  if (contract) {
    try {
      validateModelData(contract, {}, merged);
      return merged;
    } catch {
      return authoredInitialConfig;
    }
  }
  return merged;
}

export async function collectNoteExtensionBindings(
  core: Pick<CoreStore, 'getNote' | 'readRecord'>,
  notes: readonly DesktopTemplate['notes'][number][],
  noteIds: Readonly<Record<string, string>>,
  extensions: readonly DesktopExtensionSource[] | undefined,
  readBytes: (path: string) => Promise<Buffer | undefined> | Buffer | undefined,
): Promise<{
  templateKeysByCapability: Map<string, Set<string>>;
  liveNotesByCapability: Map<string, Record<string, string>>;
}> {
  const packageCapabilities = new Map<string, string[]>();
  for (const ext of extensions ?? []) {
    const receiptBytes = await readBytes(`${ext.path}/${DESKTOP_EXTENSION}`);
    if (!receiptBytes) continue;
    try {
      const receipt = JSON.parse(receiptBytes.toString('utf8')) as DesktopExtensionPublication;
      if (typeof receipt.packageName === 'string' && Array.isArray(receipt.capabilities)) {
        packageCapabilities.set(receipt.packageName, receipt.capabilities.filter((c): c is string => typeof c === 'string'));
      }
    } catch {}
  }

  const templateKeysByCapability = new Map<string, Set<string>>();
  const liveNotesByCapability = new Map<string, Record<string, string>>();
  const recordCap = (cap: string, noteKey: string, noteId?: string) => {
    if (!/^[a-z][a-z0-9-]*$/.test(cap)) return;
    let keys = templateKeysByCapability.get(cap);
    if (!keys) templateKeysByCapability.set(cap, keys = new Set());
    keys.add(noteKey);
    if (noteId) {
      let map = liveNotesByCapability.get(cap);
      if (!map) liveNotesByCapability.set(cap, map = {});
      map[noteKey] = noteId;
    }
  };

  for (const note of notes) {
    const caps = new Set<string>();
    if (note.source && !note.source.repository) {
      const prefix = note.source.path === '.' ? '' : `${note.source.path}/`;
      const manifestBytes = await readBytes(`${prefix}worka-note.json`);
      if (manifestBytes) {
        try {
          const definition = parseNotePublication(JSON.parse(manifestBytes.toString('utf8')));
          const receiptName = definition.files.find(p => publicationFileAliases(p, 'worka-source.json'));
          const receiptBytes = receiptName ? await readBytes(prefix + receiptName) : undefined;
          const sourceCaps = receiptBytes ? sourceReceiptCapabilities(JSON.parse(receiptBytes.toString('utf8'))) : [];
          const required = declaredHostRequirements(sourceCaps, definition.prerequisites?.map(item => item.name));
          for (const c of required?.capabilities ?? []) caps.add(c);
          for (const pkgName of Object.keys(definition.providers ?? {})) {
            for (const c of packageCapabilities.get(pkgName) ?? []) caps.add(c);
          }
        } catch {}
      }
    }
    const noteId = noteIds[note.key];
    if (noteId) {
      const [row, cfgSnap] = await Promise.all([
        core.getNote(noteId),
        core.readRecord<Record<string, unknown>>('states', `${noteId}:config`),
      ]);
      const contract = row ? activeExecutableContract(row.value) : undefined;
      for (const req of contract?.resources ?? []) {
        const provider = /^extension\.([^.]+)\./.exec(req.name)?.[1];
        if (provider) caps.add(provider);
      }
      for (const bindingDef of Object.values(contract?.model?.bindings ?? {})) {
        if (bindingDef.kind === 'service') caps.add(bindingDef.service);
      }
      if (row?.value.publicationDefinition) {
        try {
          const pubDef = parseNotePublication(row.value.publicationDefinition);
          for (const pkgName of Object.keys(pubDef.providers ?? {})) {
            for (const c of packageCapabilities.get(pkgName) ?? []) caps.add(c);
          }
        } catch {}
      }
      const connections = cfgSnap?.value?.connections;
      if (connections && typeof connections === 'object' && !Array.isArray(connections)) {
        for (const item of Object.values(connections as Record<string, unknown>)) {
          if (item && typeof item === 'object' && typeof (item as { provider?: unknown }).provider === 'string') {
            caps.add((item as { provider: string }).provider);
          }
        }
      }
    }
    for (const cap of caps) recordCap(cap, note.key, noteId);
  }

  return { templateKeysByCapability, liveNotesByCapability };
}

export interface ExportPortableDataInput {
  desktopId: string;
  template: DesktopTemplate;
  noteIds: Readonly<Record<string, string>>;
  core: Pick<CoreStore, 'checkRecords' | 'commitRecords' | 'dependencies' | 'getNote' | 'queryRecords' | 'readRecord' | 'scanRecords'>;
  noteFiles?: Pick<NoteFileHost, 'exportNoteFiles'>;
  extensions?: Partial<{
    exportContent(name: string, input: { desktopId: string; notes: Record<string, string>; desktopNotes: Record<string, string> }, signal?: AbortSignal): Promise<JsonValue | undefined>;
    listPortableRecordScopes(): RecordCollectionScope[];
  }>;
  readArchiveBytes: (path: string) => Buffer | undefined;
  writeArchiveFile: (archivePath: string, bytes: Buffer) => Promise<void> | void;
  signal?: AbortSignal;
}

/**
 * Writes portable note documents, binary `note-files/<sha256>`, extension content,
 * and host-managed portable extension records into `portable-data/*`, leaving `desktop.json`
 * completely free of inline business data.
 */
export async function exportPortableDataFiles(input: ExportPortableDataInput): Promise<void> {
  const { desktopId, template, noteIds, core, noteFiles, extensions, readArchiveBytes, writeArchiveFile, signal } = input;
  const idToKey = new Map<string, string>(Object.entries(noteIds).map(([key, id]) => [id, key]));
  const manifest: PortableDataManifest = { schemaVersion: 1 };
  let hasAnyData = false;

  // 1. Export note documents & collect referenced note-files per note
  const writtenBlobPaths = new Set<string>();
  const canQueryDocs = 'queryRecords' in core;
  const docs = canQueryDocs ? new NoteDocuments(core) : undefined;

  for (const note of template.notes) {
    signal?.throwIfAborted();
    const noteId = noteIds[note.key];
    if (!noteId) continue;
    const safeKey = safePortableSegment(note.key);
    const referencedFileIds = new Set<string>();
    if (note.initialConfig !== undefined) tokenizePortablePayload(note.initialConfig as unknown as JsonValue, idToKey, referencedFileIds);
    if (note.initialState !== undefined) tokenizePortablePayload(note.initialState, idToKey, referencedFileIds);

    if (docs) {
      const row = await core.getNote(noteId);
      const contract = row ? activeExecutableContract(row.value) : undefined;
      const rawDocs = await docs.exportContentDocuments(noteId, contract?.model?.collections);
      if (rawDocs) {
        const tokenizedDocs = tokenizePortablePayload(rawDocs as unknown as JsonValue, idToKey, referencedFileIds).value;
        await writeArchiveFile(
          `${PORTABLE_DATA_DIR}/notes/${safeKey}.json`,
          Buffer.from(JSON.stringify(tokenizedDocs, null, 2) + '\n', 'utf8'),
        );
        manifest.notes ??= {};
        manifest.notes[note.key] ??= {};
        hasAnyData = true;
      }
    }

    if (noteFiles?.exportNoteFiles && referencedFileIds.size > 0) {
      const exportedFiles = await noteFiles.exportNoteFiles(noteId, referencedFileIds);
      if (exportedFiles.length > 0) {
        const fileSpecs: PortableNoteFileSpec[] = [];
        for (const f of exportedFiles) {
          const archivePath = `note-files/${f.sha256}`;
          if (!writtenBlobPaths.has(archivePath)) {
            writtenBlobPaths.add(archivePath);
            await writeArchiveFile(archivePath, f.bytes);
          }
          fileSpecs.push({
            id: f.id,
            requestId: f.requestId,
            name: f.name,
            mime: f.mime,
            size: f.size,
            sha256: f.sha256,
            path: archivePath,
          });
        }
        manifest.notes ??= {};
        manifest.notes[note.key] = { ...(manifest.notes[note.key] ?? {}), files: fileSpecs };
        hasAnyData = true;
      }
    }
  }

  // 2. Export extension content & host-managed portable extension records
  const bindings = await collectNoteExtensionBindings(core, template.notes, noteIds, template.extensions, readArchiveBytes);
  const candidates = new Map<string, Record<string, string>>(bindings.liveNotesByCapability);
  for (const ext of template.extensions ?? []) {
    const receiptBytes = readArchiveBytes(`${ext.path}/${DESKTOP_EXTENSION}`);
    if (!receiptBytes) continue;
    try {
      const receipt = JSON.parse(receiptBytes.toString('utf8')) as DesktopExtensionPublication;
      for (const cap of receipt.capabilities ?? []) {
        if (/^[a-z][a-z0-9-]*$/.test(cap) && !candidates.has(cap)) candidates.set(cap, {});
      }
    } catch {}
  }

  if (extensions?.exportContent && candidates.size > 0) {
    const desktopNotes = Object.fromEntries(idToKey);
    const exportedCaps: string[] = [];
    for (const [capability, boundNotes] of [...candidates.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      signal?.throwIfAborted();
      const raw = await extensions.exportContent(capability, { desktopId, notes: boundNotes, desktopNotes }, signal);
      if (raw === undefined) continue;
      const safeCap = safePortableSegment(capability);
      const tokenized = tokenizePortablePayload(raw, idToKey).value;
      await writeArchiveFile(
        `${PORTABLE_DATA_DIR}/extensions/${safeCap}.json`,
        Buffer.from(JSON.stringify(tokenized, null, 2) + '\n', 'utf8'),
      );
      exportedCaps.push(capability);
      hasAnyData = true;
    }
    if (exportedCaps.length > 0) manifest.extensions = exportedCaps;
  }

  const portableScopes = extensions?.listPortableRecordScopes?.() ?? [];
  if (portableScopes.length > 0 && 'scanRecords' in core) {
    const relevantOwners = new Set(candidates.keys());
    const byOwner = new Map<string, RecordCollectionScope[]>();
    for (const scope of portableScopes) {
      if (scope.portable !== 'content' || !relevantOwners.has(scope.owner)) continue;
      let list = byOwner.get(scope.owner);
      if (!list) byOwner.set(scope.owner, list = []);
      list.push(scope);
    }
    const exportedRecordOwners: string[] = [];
    for (const [owner, scopes] of [...byOwner.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      signal?.throwIfAborted();
      const ownerPayload: Record<string, Record<string, JsonValue>> = {};
      for (const scope of scopes.sort((a, b) => a.collection.localeCompare(b.collection))) {
        const rows: Record<string, JsonValue> = {};
        for await (const row of core.scanRecords<JsonValue>('records', { prefix: scope.storagePrefix, indexedOnly: true })) {
          const relKey = row.key.slice(scope.storagePrefix.length);
          rows[relKey] = tokenizePortablePayload(row.value, idToKey).value;
        }
        if (Object.keys(rows).length > 0) ownerPayload[scope.collection] = rows;
      }
      if (Object.keys(ownerPayload).length > 0) {
        const safeOwner = safePortableSegment(owner);
        await writeArchiveFile(
          `${PORTABLE_DATA_DIR}/extension-records/${safeOwner}.json`,
          Buffer.from(JSON.stringify(ownerPayload, null, 2) + '\n', 'utf8'),
        );
        exportedRecordOwners.push(owner);
        hasAnyData = true;
      }
    }
    if (exportedRecordOwners.length > 0) manifest.extensionRecords = exportedRecordOwners;
  }

  if (hasAnyData) {
    await writeArchiveFile(PORTABLE_DATA_MANIFEST, Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8'));
  }
}

async function readContainedJson(root: string, relativePath: string): Promise<unknown | undefined> {
  const full = await contained(root, relativePath).catch(() => undefined);
  if (!full) return undefined;
  const info = await lstat(full).catch(() => undefined);
  if (!info || !info.isFile() || info.isSymbolicLink()) return undefined;
  return JSON.parse(await readFile(full, 'utf8'));
}

function validatePortableFileSpec(f: unknown): PortableNoteFileSpec {
  if (!f || typeof f !== 'object' || Array.isArray(f)) throw new Error('便携附件清单项无效');
  const item = f as Record<string, unknown>;
  if (
    typeof item.id !== 'string' || !/^note-file:[a-f0-9]{64}$/.test(item.id)
    || typeof item.requestId !== 'string' || !item.requestId.trim() || item.requestId.length > 256
    || typeof item.name !== 'string' || !item.name.trim() || item.name.length > 255 || /[\\/\u0000-\u001f\u007f]/.test(item.name)
    || item.name === '.' || item.name === '..'
    || typeof item.mime !== 'string' || !item.mime.trim() || item.mime.length > 255
    || typeof item.size !== 'number' || !Number.isSafeInteger(item.size) || item.size < 0
    || typeof item.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(item.sha256)
    || item.path !== `note-files/${item.sha256}`
  ) {
    throw new Error('便携附件元数据格式不合法');
  }
  return {
    id: item.id,
    requestId: item.requestId,
    name: item.name,
    mime: item.mime,
    size: item.size,
    sha256: item.sha256,
    path: item.path,
  };
}

function validatePortableDocsObject(raw: unknown): Record<string, Record<string, JsonValue>> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('便携便笺文档必须为按集合分组的对象');
  for (const rows of Object.values(raw)) {
    if (!rows || typeof rows !== 'object' || Array.isArray(rows)) throw new Error('便携便笺集合内容无效');
    for (const doc of Object.values(rows)) {
      if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new Error('便携便笺文档必须为对象');
    }
  }
  return raw as Record<string, Record<string, JsonValue>>;
}

/**
 * Reads `portable-data/*` from an extracted archive root, with seamless fallback
 * for legacy archives that still embedded `initialDocuments`, `initialFiles`, or `extensionContent` in `desktop.json`.
 */
export async function readPortableArchiveSnapshot(
  archiveRoot: string | undefined,
  template: DesktopTemplate,
): Promise<PortableArchiveSnapshot> {
  const noteDocuments = new Map<string, Record<string, Record<string, JsonValue>>>();
  const noteFiles = new Map<string, PortableNoteFileSpec[]>();
  const extensionContent = new Map<string, JsonValue>();
  const extensionRecords = new Map<string, Record<string, Record<string, JsonValue>>>();

  // Legacy inline fallback
  for (const note of template.notes) {
    if (note.initialDocuments) noteDocuments.set(note.key, note.initialDocuments);
    if (note.initialFiles?.length) noteFiles.set(note.key, note.initialFiles);
  }
  for (const [cap, payload] of Object.entries(template.extensionContent ?? {})) {
    extensionContent.set(cap, payload);
  }

  if (!archiveRoot) {
    return { noteDocuments, noteFiles, extensionContent, extensionRecords };
  }

  const rawManifest = await readContainedJson(archiveRoot, PORTABLE_DATA_MANIFEST);
  if (rawManifest !== undefined) {
    if (!rawManifest || typeof rawManifest !== 'object' || Array.isArray(rawManifest) || (rawManifest as { schemaVersion?: unknown }).schemaVersion !== 1) {
      throw new Error('portable-data/manifest.json 版本或结构无效');
    }
    const manifest = rawManifest as PortableDataManifest;
    for (const [noteKey, meta] of Object.entries(manifest.notes ?? {})) {
      const safeKey = safePortableSegment(noteKey);
      if (meta && typeof meta === 'object' && Array.isArray(meta.files) && meta.files.length > 0) {
        noteFiles.set(noteKey, meta.files.map(validatePortableFileSpec));
      }
      const docsJson = await readContainedJson(archiveRoot, `${PORTABLE_DATA_DIR}/notes/${safeKey}.json`);
      if (docsJson !== undefined) {
        noteDocuments.set(noteKey, validatePortableDocsObject(docsJson));
      }
    }
    for (const note of template.notes) {
      if (noteDocuments.has(note.key)) continue;
      const safeKey = safePortableSegment(note.key);
      const docsJson = await readContainedJson(archiveRoot, `${PORTABLE_DATA_DIR}/notes/${safeKey}.json`);
      if (docsJson !== undefined) {
        noteDocuments.set(note.key, validatePortableDocsObject(docsJson));
      }
    }
    for (const cap of manifest.extensions ?? []) {
      if (!/^[a-z][a-z0-9-]*$/.test(cap)) throw new Error(`无效扩展名称：${cap}`);
      const extJson = await readContainedJson(archiveRoot, `${PORTABLE_DATA_DIR}/extensions/${safePortableSegment(cap)}.json`);
      if (extJson !== undefined) extensionContent.set(cap, extJson as JsonValue);
    }
    for (const owner of manifest.extensionRecords ?? []) {
      if (!/^[a-z][a-z0-9-]*$/.test(owner)) throw new Error(`无效扩展记录归属：${owner}`);
      const recJson = await readContainedJson(archiveRoot, `${PORTABLE_DATA_DIR}/extension-records/${safePortableSegment(owner)}.json`);
      if (recJson && typeof recJson === 'object' && !Array.isArray(recJson)) {
        extensionRecords.set(owner, recJson as Record<string, Record<string, JsonValue>>);
      }
    }
  }

  return { noteDocuments, noteFiles, extensionContent, extensionRecords };
}

export async function restorePortableNoteFiles(
  archiveRoot: string,
  noteKeysToIds: ReadonlyMap<string, string>,
  noteFilesByKey: ReadonlyMap<string, readonly PortableNoteFileSpec[]>,
  core: Pick<CoreStore, 'getNote'>,
  noteFilesHost: Pick<NoteFileHost, 'put'>,
  signal?: AbortSignal,
): Promise<{
  desktopFileIdMap: Map<string, string>;
  perNoteFileIdMaps: Map<string, Map<string, string>>;
}> {
  const desktopFileIdMap = new Map<string, string>();
  const perNoteFileIdMaps = new Map<string, Map<string, string>>();
  for (const [noteKey, specs] of noteFilesByKey) {
    const targetNoteId = noteKeysToIds.get(noteKey);
    if (!targetNoteId || !specs.length) continue;
    signal?.throwIfAborted();
    const targetNote = (await core.getNote(targetNoteId))?.value;
    let localMap = perNoteFileIdMaps.get(targetNoteId);
    if (!localMap) perNoteFileIdMaps.set(targetNoteId, localMap = new Map());
    // Upload requests are unique per source owner. A note can also reference its siblings' files.
    const sourceByRequest = new Map<string, string | null>();
    for (const { requestId, id } of specs) {
      const previous = sourceByRequest.get(requestId);
      sourceByRequest.set(requestId, previous === undefined || previous === id ? id : null);
    }
    for (const fileSpec of specs) {
      signal?.throwIfAborted();
      const filePath = await contained(archiveRoot, fileSpec.path);
      const info = await lstat(filePath);
      if (!info.isFile() || info.isSymbolicLink() || info.size !== fileSpec.size) {
        throw new Error(`桌面附件文件缺失或大小不匹配：${fileSpec.name}`);
      }
      const bytes = await readFile(filePath);
      const actualSha = createHash('sha256').update(bytes).digest('hex');
      if (bytes.length !== fileSpec.size || actualSha !== fileSpec.sha256) {
        throw new Error(`桌面附件完整性校验失败：${fileSpec.name}`);
      }
      let requestId = fileSpec.requestId;
      if (sourceByRequest.get(requestId) === null) {
        // Preserve every unambiguous request ID, including ones named after another file.
        requestId = fileSpec.id;
        for (let suffix = 1; sourceByRequest.has(requestId); suffix++) requestId = `${fileSpec.id}:${suffix}`;
      }
      const saved = await noteFilesHost.put(
        {
          name: fileSpec.name,
          mime: fileSpec.mime,
          requestId,
          base64: bytes.toString('base64'),
        },
        { access: { noteId: targetNoteId, version: targetNote?.codeVersion ?? '', caller: { kind: 'user' } } },
      );
      localMap.set(fileSpec.id, saved.id);
      desktopFileIdMap.set(fileSpec.id, saved.id);
    }
  }
  return { desktopFileIdMap, perNoteFileIdMaps };
}

export async function preparePortableExtensionRecordWrites(
  extensionRecords: ReadonlyMap<string, Record<string, Record<string, JsonValue>>>,
  scopes: readonly RecordCollectionScope[],
  noteKeyToId: ReadonlyMap<string, string>,
  core: Pick<CoreStore, 'readRecord'>,
  signal?: AbortSignal,
): Promise<RecordCommitWrite[]> {
  const writes = new Map<string, RecordCommitWrite>();
  for (const [owner, collections] of extensionRecords) {
    for (const [collectionName, entries] of Object.entries(collections)) {
      const scope = scopes.find(s => s.portable === 'content' && s.owner === owner && s.collection === collectionName);
      if (!scope || !entries || typeof entries !== 'object' || Array.isArray(entries)) continue;
      for (const [relKey, rawValue] of Object.entries(entries)) {
        signal?.throwIfAborted();
        if (!relKey || relKey.includes('\0') || relKey.length > 2048) continue;
        const fullKey = scope.storagePrefix + relKey;
        if (writes.has(fullKey) || await core.readRecord('records', fullKey)) continue;
        const resolved = resolvePortablePayload(rawValue, noteKeyToId).value;
        // Keep the per-record budget that writeRecord applies to ordinary extension writes.
        admitRecordValue('records', fullKey, resolved, originWithDevice(undefined));
        writes.set(fullKey, { table: 'records', key: fullKey, value: resolved, expectedRevision: null });
      }
    }
  }
  return [...writes.values()];
}
