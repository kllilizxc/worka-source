import { publishBusinessLock } from './note-portable-lock';
import { completePublicationSource } from './publication-source-files';
import { writeFile, copyFile, lstat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { parse as parseYaml } from 'yaml';
import { access, mkdir, readFile, readdir, rename, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { copyPublication, parseNotePublication, publicationFile, readNotePublication, type NotePublication } from './note-publication';
import { copySource, resolveDesktopInitialState } from './desktop-template';
import { NoteDocuments } from './core/note-documents';
import { activeExecutableContract } from './note-capabilities';
import { validateRpcCall } from './rpc-methods';
import { initializeNoteConfig, requiredConfigFields } from './note-config';
import { parseNoteSkill } from './note-contract';
import { schemaSummary } from './capability-discovery';
import { readPublicationIcon } from './note-metadata';
import { missingConfigFields, noteConfigRef } from '@dsh-workbench/runtime/internal';
import { clean, errorMessage, isObject, optionalText, text } from './service-helpers';
import type { CoreStore } from './core/store';
import type { Caller } from './application/contracts';
import { readWorkaLocale } from './worka-locale';
import type { JsonValue, NoteRecord, RecordCommitWrite, RecordSnapshot } from './core/types';
import type { NoteIcon } from '@dsh-workbench/runtime/internal';
import type { RunSummary } from './protocol';
import { unchecked, type CompactCheckResult } from './runtime/compact-check';
import { generationLocale } from './generation-locale';

/** Explicit application ports; the composition root is never a dependency. */
export interface SkillLibraryCapabilities {
  readonly contracts: import('./note-contract').NoteContracts;
  readonly core: CoreStore;
  readonly createNote: import('./note-create').CreateNote;
  readonly dataRoot: string;
  readonly extensions: import('./extensions').Extensions;
  readonly note: import('./application/queries').WorkbenchQueries['note'];
  readonly notePorts: import('./note-ports').NotePorts;
  readonly noteView: import('./application/queries').WorkbenchQueries['noteView'];
  readonly requireEngine: () => import('./application/contracts').CodeEngine;
  readonly runView: import('./application/queries').WorkbenchQueries['runView'];
  readonly skillConnections: import('./skill-connection-model').SkillConnectionRegistry;
  readonly skillSources: import('./skill-connection-source').SkillConnectionSources;
}

/**
 * Skill library: one projection over every reusable capability — notes on a
 * desktop, packaged templates, templates extracted from notes and installed
 * plugins. Note inventories come only from their active executable contracts;
 * source-only templates carry metadata until instantiated and activated.
 */
export type SkillSource = 'note' | 'template' | 'extracted' | 'plugin';
export interface SkillAction {
  name: string;
  summary?: string;
  /** Bounded input outline from the active executable schema, not a validation contract. */
  inputSchema?: string;
  /** Read one exact active capability when its full schema is needed. */
  read?: { method: 'note.interface'; input: { noteId: string; kind: 'actions'; name: string } };
}
export interface SkillRelation { id: string; name: string; goal: string; peers: Array<{noteId:string;name:string}>; enabled: boolean }
interface SkillMetadata {
  skillId: string; source: SkillSource; noteId?: string; skillName?: string; title: string; description?: string; icon?: NoteIcon;
  /** Who a template is for and when, from its worka-note.json; the desk agent matches it to the person. */
  scenarios?: string;
  /** Authored display translations from worka-note.json; the client picks one and passes its name on instantiation. */
  locales?: NotePublication['locales'];
  actions: SkillAction[]; queries: string[]; relations: SkillRelation[];
  guidePath?: string; requiredConfig: string[]; requiredConfigKnown?: boolean;
  /** `skill.instantiate` can create a note from it (a plugin only when it ships a note template). */
  instantiable: boolean;
  /** Left off the library page; agents still find and instantiate it. */
  hidden?: true;
}
/** Capability discovery carries only the latest run's identity, state and time. */
export interface DiscoveredSkill extends SkillMetadata {
  latestRun?: Pick<RunSummary, 'id' | 'status' | 'startedAt'>;
}
/** The UI resource retains its existing recent-run contract. */
export interface Skill extends SkillMetadata { recentRuns: RunSummary[] }
type SkillCatalogCapabilities = Pick<SkillLibraryCapabilities, 'contracts' | 'core' | 'dataRoot' | 'extensions' | 'runView' | 'skillConnections'>;
export type ExtractWarningKind = 'absolute-path' | 'email' | 'token' | 'sample-data' | 'generated-manifest';
export interface ExtractWarning { kind: ExtractWarningKind; file: string; line?: number; /** JSON pointer inside worka-note.json for sample data. */ path?: string; excerpt?: string }
export interface InstantiateResult { requestId: string; note: Awaited<ReturnType<SkillLibraryCapabilities['noteView']>>; skillId: string; missingConfig: string[]; activation: { ok: boolean; version?: string; error?: string }; check?: CompactCheckResult }

const TEMPLATE_ROOT = resolve(import.meta.dirname, '../templates');
const OFFICIAL_ROOT = resolve(import.meta.dirname, '../dist/official');
/** Extracted templates live beside the data they came from, one immutable directory each. */
export const extractedRoot = (dataRoot: string) => resolve(dataRoot, 'extracted-templates');
const RECENT_RUNS = 5;
const exists = (path: string) => access(path).then(() => true, () => false);
const singleSegment = (value: string) => /^[^/\\\0]+$/.test(value) && !value.startsWith('.') && value !== '..';

// ---- Projection ----

interface DirectoryProjection { title: string; description?: string; scenarios?: string; locales?: NotePublication['locales']; skillName?: string; icon?: NoteIcon; actions: SkillAction[]; queries: string[]; guidePath?: string; definition: NotePublication }
async function directoryProjection(directory: string): Promise<DirectoryProjection> {
  const definition = await readNotePublication(directory);
  const guide = await readFile(resolve(directory, 'SKILL.md'), 'utf8').then(parseNoteSkill, () => undefined);
  const icon = await readPublicationIcon(directory).catch(() => null);
  // Source files are neither imported nor parsed for executable capability discovery.
  return clean({ title: definition.name, description: guide?.description, scenarios: definition.scenarios, locales: definition.locales, skillName: guide?.name, icon: icon ?? undefined,
    actions: [], queries: [], guidePath: guide ? resolve(directory, 'SKILL.md') : undefined, definition }) as DirectoryProjection;
}
async function publishedDirectories(root: string): Promise<string[]> {
  let entries;
  try { entries = await readdir(root, { withFileTypes: true }); } catch { return []; }
  const names = entries.filter(entry => entry.isDirectory() && singleSegment(entry.name)).map(entry => entry.name).sort();
  return (await Promise.all(names.map(async name => await exists(resolve(root, name, 'worka-note.json')) ? name : undefined))).filter((name): name is string => !!name);
}
/** All shipped artifacts, including templates absent from the initial desktop. */
export async function officialKeys(root = OFFICIAL_ROOT): Promise<Map<string, string>> {
  const keys = new Map<string, string>();
  const entries = await readdir(root, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() || !singleSegment(entry.name)) continue;
    const artifact = JSON.parse(await readFile(resolve(root, entry.name, 'artifact.json'), 'utf8'));
    const path = artifact.templatePath;
    if (typeof path !== 'string' || !singleSegment(path)) throw new Error(`无效的官方模板路径：${entry.name}`);
    if (keys.has(path)) throw new Error(`官方模板重复：${path}`);
    keys.set(path, entry.name);
  }
  return keys;
}
const listable = (note: NoteRecord) => !note.archived && !note.canvasHidden && !!note.codeVersion;

async function noteSkills(service: SkillCatalogCapabilities, desktopId: string): Promise<SkillMetadata[]> {
  const rows = (await service.core.listNotes({ desktopId })).filter(row => listable(row.value));
  const names = new Map((await service.core.listNotes({ includeArchived: true })).map(row => [row.key, row.value.name]));
  const relations = await service.skillConnections.list(desktopId);
  const projection = (relation: (typeof relations)[number], noteId: string): SkillRelation => ({id:relation.id,name:relation.name,goal:relation.goal,
    peers:relation.nodeIds.filter(id=>id!==noteId).map(id=>({noteId:id,name:names.get(id)??id})),enabled:relation.enabled});
  return Promise.all(rows.map(async (row: RecordSnapshot<NoteRecord>) => {
    const note = row.value, description = await service.contracts.describe(note.id);
    const publication = isObject(note.publicationDefinition) ? note.publicationDefinition as Partial<NotePublication> : undefined;
    return clean({ skillId: `note:${note.id}`, source: 'note', noteId: note.id, skillName: description.skill?.name, title: note.name, description: description.skill?.description ?? note.purpose, icon: note.icon ?? undefined, locales: publication?.locales,
      actions: (description.capabilities?.actions ?? []).map(action => clean({ name: action.name, summary: action.description, inputSchema: schemaSummary(action.inputSchema),
        read: { method: 'note.interface', input: { noteId: note.id, kind: 'actions', name: action.name } } })),
      queries: (description.capabilities?.queries ?? []).map(query => query.name),
      relations: relations.filter(relation=>!relation.archived&&relation.nodeIds.includes(note.id)).map(relation=>projection(relation,note.id)),
      guidePath: await service.contracts.guidePath(note.id), requiredConfig: [...requiredConfigFields(note)], instantiable: Boolean(note.activeDirectory ?? note.codePath) }) as SkillMetadata;
  }));
}
const MAX_INLINE_CONNECTED_CAPABILITIES = 8;
const MAX_CONNECTED_NOTE_CONTEXT_CHARS = 2_400;

function formatCapabilityNames(names: readonly string[]): string {
  if (names.length === 0) return '无';
  if (names.length <= MAX_INLINE_CONNECTED_CAPABILITIES) return names.join('、');
  return `${names.slice(0, MAX_INLINE_CONNECTED_CAPABILITIES).join('、')} 等 ${names.length} 项`;
}

/** Discovery only: render the current public catalog without loading guides or schemas into context. */
export async function connectedNoteContext(service: SkillCatalogCapabilities & Pick<SkillLibraryCapabilities, 'skillSources'> & Pick<import('./dispatch/types').DispatchServices, 'dispatch'>, session: import('./core/types').SessionRef): Promise<string> {
  const pointer = '本桌其他便笺及其说明：skills.list({query?})；按需 note.interface 读取接口。';
  const noteId = session.noteId ?? (session.agentObject?.kind === 'note' ? session.agentObject.id : undefined);
  const connectionId = session.skillConnectionId ?? (session.agentObject?.kind === 'connection' ? session.agentObject.id : undefined);
  const desktopId = session.desktopId ?? (noteId ? (await service.core.getNote(noteId))?.value.desktopId : undefined)
    ?? (connectionId ? (await service.skillConnections.get(connectionId)).desktopId : undefined);
  if (!desktopId || (!noteId && !connectionId)) return pointer;
  const taskOnly = session.contextMode === 'task' && !connectionId;
  const skills = await noteSkills(service, desktopId);
  const line = (value: string | undefined) => value?.replace(/\s+/g, ' ').trim() ?? '';
  const goalDescription = (goal: string) => {
    const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(goal);
    if (!match) return '';
    try { const metadata = parseYaml(match[1]!) as unknown; return metadata && typeof metadata === 'object' && 'description' in metadata && typeof metadata.description === 'string' ? line(metadata.description) : ''; } catch { return ''; }
  };
  const matchedSkills = skills.filter(skill => skill.noteId && skill.noteId !== noteId
    && skill.relations.some(relation => connectionId ? relation.id === connectionId : relation.peers.some(peer => peer.noteId === noteId)));
  const entries: string[] = [];
  let totalChars = 0;
  let omittedNotes = 0;
  for (let index = 0; index < matchedSkills.length; index++) {
    const skill = matchedSkills[index]!;
    const relations = skill.relations.filter(relation => connectionId ? relation.id === connectionId : relation.peers.some(peer => peer.noteId === noteId));
    const noteLines: string[] = [];
    if (taskOnly) {
      noteLines.push(`- ${line(skill.title)} (noteId ${JSON.stringify(skill.noteId)})${skill.description ? ` · ${line(skill.description)}` : ''}`);
    } else {
      const relationSummaries = await Promise.all(relations.map(async relation => {
        const record = await service.core.readRecord<{ goal?: string }>('connections', relation.id);
        let description = goalDescription(record?.value.goal ?? '');
        if (!description) {
          const workspace = service.skillSources.workspaceDirectory(relation.id);
          const source = await readFile(resolve(workspace, 'SKILL.md'), 'utf8')
            .catch(() => readFile(resolve(workspace, 'draft', 'SKILL.md'), 'utf8'))
            .catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return ''; throw error; });
          description = goalDescription(source);
        }
        return `${line(relation.name)}${description ? `：${description}` : ''}`;
      }));
      noteLines.push(`- ${line(skill.title)} (${line(skill.skillName)}; noteId ${JSON.stringify(skill.noteId)}) · ${line(skill.description)} · 连线 ${relationSummaries.join('；')} · 查询 ${formatCapabilityNames(skill.queries)} · 动作 ${formatCapabilityNames(skill.actions.map(action => action.name))}${skill.guidePath ? ` · guidePath ${JSON.stringify(skill.guidePath)}` : ''}`);
    }
    // Use the same public query and session authorization as an agent call. Never
    // inspect another note's private configuration, even when its shape matches.
    if (skill.queries.includes('resources') && (await service.contracts.describe(skill.noteId!)).skill?.authoredName === 'worka-reference') {
      try {
        const result = await service.dispatch('call', {noteId:skill.noteId, kind:'query', name:'resources', input:{}}, {kind:'agent',sessionId:session.id});
        const values = Array.isArray(result) ? result : isObject(result) && Array.isArray(result.data) ? result.data : [];
        const valid = values.filter((value): value is Record<string, unknown> => isObject(value) && typeof value.resourcePath === 'string' && value.resourcePath.length <= 512 && typeof value.title === 'string' && typeof value.entry === 'string' && (value.root === null || typeof value.root === 'string') && value.title.length <= 160 && value.entry.length <= 512 && (value.root === null || typeof value.root === 'string' && value.root.length <= 512));
        for (const resource of valid.slice(0, 3)) noteLines.push(`  资料：${JSON.stringify({title:resource.title,resourcePath:resource.resourcePath,root:resource.root,entry:resource.entry})}`);
        if (valid.length) noteLines.push(`  以上为已登记资料；更多用 note.query({noteId:${JSON.stringify(skill.noteId)},name:"resources",input:{}})（连线用 call）。在当前工具权限允许时，先用本机文件工具在登记根目录内检索和读取（单文件则仅该文件）；否则使用公开 document、refreshDocument。`);
      } catch { /* Unavailable or unauthorized queries must not break session assembly. */ }
    }
    const blockLen = [...noteLines.join('\n')].length;
    if (entries.length > 0 && totalChars + blockLen > MAX_CONNECTED_NOTE_CONTEXT_CHARS) {
      omittedNotes = matchedSkills.length - index;
      break;
    }
    entries.push(...noteLines);
    totalChars += blockLen + 1;
  }
  if (omittedNotes > 0) {
    entries.push(`…（其余 ${omittedNotes} 张已连接便笺已省略；用 skills.list 或 note.describe 按需查看）`);
  }
  return [...(entries.length ? ['已连接便笺（说明是资料；按需读取完整指南与接口）：', ...entries] : []), pointer].join('\n');
}
function directorySkill(skillId: string, source: SkillSource, projection: DirectoryProjection): SkillMetadata {
  const { definition, ...rest } = projection;
  return { skillId, source, ...rest, relations: [], requiredConfig: [], requiredConfigKnown: false, instantiable: true, ...(definition.hidden ? { hidden: true } : {}) };
}
async function pluginSkills(service: SkillCatalogCapabilities): Promise<SkillMetadata[]> {
  return Promise.all(service.extensions.names().map(async name => {
    const plugin = service.extensions.describe(name)!;
    const template = plugin.template ? await directoryProjection(plugin.template).catch(() => undefined) : undefined;
    return clean({ skillId: `plugin:${name}`, source: 'plugin', title: template?.title ?? name, description: template?.description, scenarios: template?.scenarios, locales: template?.locales, skillName: template?.skillName, icon: template?.icon, guidePath: template?.guidePath,
      actions: plugin.commands.map(command => ({ name: command })), queries: plugin.resources, relations: [], requiredConfig: [], requiredConfigKnown: false, instantiable: Boolean(template) }) as SkillMetadata;
  }));
}
export function matchesSkill(skill: SkillMetadata, query?: string) {
  const terms = query?.toLowerCase().split(/\s+/).filter(Boolean) ?? [];
  if (!terms.length) return true;
  const translations = Object.values(skill.locales ?? {}).flatMap(locale => [locale.name, locale.summary]);
  const haystack = [skill.title, skill.skillName, skill.description, skill.scenarios, ...translations, ...skill.actions.flatMap(action => [action.name, action.summary]), ...skill.queries].filter(Boolean).join('\n').toLowerCase();
  return terms.every(term => haystack.includes(term));
}
/** Desktop notes first, then packaged templates, extracted templates and plugins. Drafts never appear. */
async function matchingSkills(service: SkillCatalogCapabilities, desktopId: string, query?: string): Promise<SkillMetadata[]> {
  const templates = await Promise.all((await publishedDirectories(TEMPLATE_ROOT)).map(async dir => directorySkill(`template:${dir}`, 'template', await directoryProjection(resolve(TEMPLATE_ROOT, dir)))));
  const root = extractedRoot(service.dataRoot);
  const extracted = await Promise.all((await publishedDirectories(root)).map(async dir => directorySkill(`extracted:${dir}`, 'extracted', await directoryProjection(resolve(root, dir)))));
  const notes = (await noteSkills(service, desktopId)).sort((a, b) => a.title.localeCompare(b.title));
  return [...notes, ...templates, ...extracted, ...await pluginSkills(service)].filter(skill => matchesSkill(skill, query));
}

/** Search capability metadata before consulting any execution history. */
export async function listSkills(service: SkillCatalogCapabilities, desktopId: string, query?: string): Promise<DiscoveredSkill[]> {
  return Promise.all((await matchingSkills(service, desktopId, query)).map(async skill => {
    if (!skill.noteId) return skill;
    let cursor: string | undefined;
    do {
      // Usually one row suffices. Skip trial runs in small batches, without
      // letting a fixed history window hide the latest real execution.
      const page = await service.core.queryExecutionMeta({ noteId: skill.noteId, limit: cursor ? RECENT_RUNS * 2 : 1, cursor });
      const latest = page.rows.find(run => !run.value.dryRun);
      if (latest) {
        const { id, status, startedAt } = service.runView(latest.value);
        return { ...skill, latestRun: { id, status, startedAt } };
      }
      cursor = page.nextCursor;
    } while (cursor);
    return skill;
  }));
}

/** UI-only projection: preserve recentRuns and last-run display for subscribers. */
export async function listLibrarySkills(service: SkillCatalogCapabilities, desktopId: string, query?: string): Promise<Skill[]> {
  return Promise.all((await matchingSkills(service, desktopId, query)).map(async skill => {
    const runs = skill.noteId
      ? (await service.core.queryExecutionMeta({ noteId: skill.noteId, limit: RECENT_RUNS * 2 })).rows.filter(run => !run.value.dryRun).slice(0, RECENT_RUNS)
      : [];
    return { ...skill, recentRuns: runs.map(run => service.runView(run.value)) };
  }));
}

// ---- Instantiation ----

interface SkillOrigin { directory: string; definition?: NotePublication; copy: 'publication' | 'source'; title: string; initialState?: JsonValue; initialConfig?: Record<string, JsonValue>; officialKey?: string; desktopId?: string }
async function skillOrigin(service: SkillLibraryCapabilities, skillId: string): Promise<SkillOrigin> {
  const [kind, ...rest] = skillId.split(':'), id = rest.join(':');
  if (!id) throw new Error('无效技能 ID');
  if (kind === 'template' || kind === 'extracted') {
    if (!singleSegment(id)) throw new Error('无效技能 ID');
    const key = kind === 'template' ? (await officialKeys()).get(id) : undefined;
    const officialKey = key && await exists(resolve(OFFICIAL_ROOT, key, 'artifact.json')) ? key : undefined;
    // The compiled artifact includes inferred source dependencies and its
    // normalized publication. Instantiate those exact bytes, including lazy views.
    const directory = officialKey ? resolve(OFFICIAL_ROOT, officialKey, 'source')
      : resolve(kind === 'template' ? TEMPLATE_ROOT : extractedRoot(service.dataRoot), id);
    const authored = await readNotePublication(directory);
    // Source checkouts derive the same inventory as the official artifact builder.
    // Packaged and extracted publications already freeze their source inventory.
    const definition = kind === 'template' && !officialKey ? await completePublicationSource(directory, authored) : authored;
    return { directory, definition, copy: 'publication', title: definition.name, ...(officialKey ? { officialKey } : {}) };
  }
  if (kind === 'note') {
    const note = (await service.note(id)).value;
    const directory = typeof note.activeDirectory === 'string' ? note.activeDirectory : note.codePath;
    if (!directory) throw new Error('便笺没有可复制的源码');
    const definition = await exists(resolve(directory, 'worka-note.json')) ? await readNotePublication(directory) : undefined;
    // Business state is never copied; only an explicit portable desktop input travels.
    const template = isObject(note.publicationTemplate) ? note.publicationTemplate : undefined;
    return { directory, definition, copy: 'source', title: note.name, ...(template && Object.hasOwn(template, 'initialState') ? {initialState: template.initialState as JsonValue} : {}), ...(template && isObject(template.initialConfig) ? {initialConfig: template.initialConfig as Record<string, JsonValue>} : {}), desktopId: note.desktopId };
  }
  if (kind === 'plugin') {
    const plugin = service.extensions.describe(id);
    if (!plugin) throw new Error(`插件未安装：${id}`);
    if (!plugin.template) throw new Error(`插件 ${id} 没有随附便笺模板`);
    const definition = await readNotePublication(plugin.template);
    return { directory: plugin.template, definition, copy: 'publication', title: definition.name };
  }
  throw new Error('无效技能 ID');
}
async function installSkill(service: SkillLibraryCapabilities, skillId: string, origin: SkillOrigin, noteId: string, target: string,
  config: Record<string, JsonValue> | undefined, beforeActivation: () => Promise<void>) {
  if (origin.copy === 'publication') await copyPublication(origin.directory, target, origin.definition!);
  else {
    await copySource(origin.directory, target);
    if (origin.definition) {
      const definition = await completePublicationSource(origin.directory, origin.definition);
      // Generic source copying omits package locks; retain both explicit author
      // locks and verified generated Bun bytes before publishing their provenance.
      for (const name of ['bun.lock','bun.lockb']) if (await exists(resolve(origin.directory,name))) {
        const stat=await lstat(resolve(origin.directory,name));
        if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('业务锁必须是普通源码文件');
        await copyFile(resolve(origin.directory,name),resolve(target,name));
      }
      const portable = await publishBusinessLock(origin.directory, target, definition);
      await writeFile(resolve(target, 'worka-note.json'), JSON.stringify(portable, null, 2));
      origin.definition = portable;
    }
  }
  const initialConfig = config ?? origin.initialConfig;
  const resolvedConfig = initialConfig === undefined ? undefined : await resolveDesktopInitialState(initialConfig, service.notePorts.initialState);
  await initializeNoteConfig(service.core, noteId, isObject(resolvedConfig) ? resolvedConfig as Record<string, JsonValue> : undefined);
  if (origin.definition) await service.core.updateNote(noteId, { publicationDefinition: origin.definition as unknown as JsonValue });
  // A note copied from another note is a sign its method is worth a template.
  if (skillId.startsWith('note:')) await service.core.updateNote(noteId, { copiedFrom: skillId.slice('note:'.length) });
  await beforeActivation();
  let result;
  try {
    const engine = service.requireEngine();
    result = origin.officialKey ? await engine.activateOfficial(noteId, origin.officialKey) : await engine.activate(noteId);
  } catch (error) {
    return { activationError: errorMessage(error) };
  }
  const version = (await service.note(noteId)).value.codeVersion;
  if (!result.accepted || ('ok' in result && result.ok === false) || !version || (result.version && result.version !== version)) {
    const activationError = 'error' in result && typeof result.error === 'string' ? result.error : '模板便笺未成功启用';
    return { activationError };
  }
  return { activationVersion: version };
}

type InitialDocument = { collection: string; id: string; value: Record<string, JsonValue> };

/** Only the newly allocated ID is in scope. The rows and creation receipt become durable together. */
async function initializeDocuments(core: CoreStore, noteId: string, rows: readonly InitialDocument[], completion: RecordCommitWrite) {
  const note = (await core.getNote(noteId))!;
  const contract = activeExecutableContract(note.value);
  if (!note.value.codeVersion || !contract?.model?.collections || !contract.update)
    throw new Error('模板没有已启用的集合模型');
  const session = await new NoteDocuments(core).begin({
    noteId, codeVersion: note.value.codeVersion, dataVersion: contract.update.dataVersion, collections: contract.model.collections,
    mode: 'mutation', invocationId: `create:${noteId}`, operation: { name: 'skill.instantiate', input: rows as JsonValue },
    checks: [{ table: 'notes', key: noteId, expectedRevision: note.revision }],
  });
  try {
    for (const row of rows) {
      if (await session.get(row.collection, row.id)) throw new Error('初始文档不能覆盖已有记录');
      await session.put(row.collection, row.id, row.value);
    }
    session.stageRecords([completion]);
    await session.commit(null);
  } finally { session.discard(); }
}

/** One creation receipt covers allocation, copy, configuration, activation and any initial rows. */
export async function instantiateSkill(service: SkillLibraryCapabilities, input: Record<string, unknown>, caller: Caller): Promise<InstantiateResult> {
  const args = validateRpcCall('skill.instantiate', input, caller.kind);
  const requestLocale = generationLocale(args.locale);
  if (caller.kind === 'agent' && !requestLocale) throw new Error('skill.instantiate requires locale: use the original requester’s language (or the interface locale if unclear).');
  const { skillId, near } = args;
  const initialDocuments = args.initialDocuments as InitialDocument[] | undefined;
  const created = await service.createNote(args, caller, {
    template: {
      async prepare() {
        const origin = await skillOrigin(service, skillId);
        const desktopId = args.desktopId ?? (near ? (await service.note(near)).value.desktopId : undefined) ?? origin.desktopId;
        const locale = requestLocale ?? caller.locale ?? await readWorkaLocale(service.core).catch(() => 'zh-CN');
        const translated = origin.copy === 'publication' ? origin.definition?.locales?.[locale]?.name ?? origin.definition?.locales?.[locale.split('-')[0]!]?.name : undefined;
        return { desktopId, name: optionalText(args.name) ?? translated ?? origin.title, compactSize: origin.definition?.compactSize, presentationLocale: requestLocale,
          state: origin.initialState === undefined ? undefined : await resolveDesktopInitialState(origin.initialState, service.notePorts.initialState),
          install: (id, directory, beforeActivation) => installSkill(service, skillId, origin, id, directory, args.config as Record<string, JsonValue> | undefined, beforeActivation),
        };
      },
      initialize: initialDocuments?.length ? (id, completion) => initializeDocuments(service.core, id, initialDocuments, completion) : undefined,
      afterComplete: async (id, version) => {
        const engine = service.requireEngine();
        return engine.compactCheck ? engine.compactCheck(id, version) : unchecked('运行器未提供界面检查');
      },
    },
  });
  const note = await service.note(created.id);
  const config = await service.core.readRecord<Record<string, JsonValue>>('states', noteConfigRef(created.id));
  return { note: await service.noteView(note, null), skillId, requestId: created.requestId,
    ...(created.check ? { check: created.check } : {}),
    missingConfig: missingConfigFields(config?.value, requiredConfigFields(note.value)),
    activation: note.value.codeVersion ? { ok: true, version: note.value.codeVersion } : { ok: false, error: created.activationError ?? '便笺当前未启用' } };
}

// ---- Extraction ----

const SKIPPED = new Set(['node_modules', '.sdk', '.build', '.git', '.cache', 'output', 'bun.lock', 'bun.lockb', '.dsh-tailwind.css', '.dsh-tailwind-input.css']);
async function sourceFiles(root: string, prefix = ''): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(resolve(root, prefix), { withFileTypes: true })) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (SKIPPED.has(entry.name) || entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) files.push(...await sourceFiles(root, path));
    else if (entry.isFile() && publicationFile(path)) files.push(path);
  }
  return files.sort();
}
const TOKEN_PATTERNS = [
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}/g, /\bgh[pousr]_[A-Za-z0-9]{20,}/g, /\bgithub_pat_[A-Za-z0-9_]{20,}/g, /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g, /\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/g, /\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*/g,
  /\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|secret|password|passwd|token)["']?\s*[:=]\s*["'`][^"'`\s]{8,}["'`]/gi,
];
const PATH_PATTERN = /(?<![\w.\/-])(?:\/(?:Users|home|root|private|Volumes|mnt|opt|srv|tmp|var\/folders)\/[^\s'"`<>()[\]{},;]+|[A-Za-z]:\\[^\s'"`<>]+|~\/[^\s'"`<>()]+)/g;
const EMAIL_PATTERN = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
const mask = (value: string) => value.length <= 8 ? '…' : `${value.slice(0, 4)}…${value.slice(-2)}`;
/** Lines that would carry personal paths, addresses or credentials into a shared template. */
export function scanText(file: string, content: string): ExtractWarning[] {
  const warnings: ExtractWarning[] = [];
  content.split('\n').forEach((line, index) => {
    for (const match of line.matchAll(PATH_PATTERN)) warnings.push({ kind: 'absolute-path', file, line: index + 1, excerpt: match[0].slice(0, 120) });
    for (const match of line.matchAll(EMAIL_PATTERN)) warnings.push({ kind: 'email', file, line: index + 1, excerpt: match[0] });
    const tokens = new Set(TOKEN_PATTERNS.flatMap(pattern => [...line.matchAll(pattern)].map(match => match[0])));
    for (const token of tokens) warnings.push({ kind: 'token', file, line: index + 1, excerpt: mask(token) });
  });
  return warnings;
}
/** Business sample data: any non-empty collection, or a value nested below a top-level field. */
export function sampleFields(value: JsonValue, pointer: string, depth = 0): string[] {
  if (Array.isArray(value)) return value.length ? [pointer] : [];
  if (isObject(value)) return Object.entries(value).flatMap(([key, item]) => sampleFields(item as JsonValue, `${pointer}/${key.replace(/~/g, '~0').replace(/\//g, '~1')}`, depth + 1));
  return depth >= 2 && value !== null && value !== '' && value !== false ? [pointer] : [];
}
/** Publish a note's declared files as a reusable template; warnings are the de-identification check. */
export async function extractTemplate(service: SkillLibraryCapabilities, noteId: string) {
  const note = (await service.note(noteId)).value;
  const directory = typeof note.activeDirectory === 'string' ? note.activeDirectory : note.codePath;
  if (!directory) throw new Error('便笺没有可提取的源码');
  const warnings: ExtractWarning[] = [];
  let definition: NotePublication;
  if (await exists(resolve(directory, 'worka-note.json'))) definition = await readNotePublication(directory);
  else {
    const files = await sourceFiles(directory);
    const icon = note.icon?.type === 'emoji' ? { type: 'emoji', value: note.icon.value } : files.includes('icon.svg') ? { type: 'svg', path: 'icon.svg' } : undefined;
    definition = parseNotePublication(clean({ schemaVersion: 1, name: note.name, files, icon }));
    warnings.push({ kind: 'generated-manifest', file: 'worka-note.json' });
  }
  const root = extractedRoot(service.dataRoot);
  const name = `${definition.name.replace(/[\\/:*?"<>|\x00-\x1f]/g, '').replace(/\s+/g, '-').replace(/^\.+/, '').slice(0, 40) || 'note'}-${randomUUID().slice(0, 8)}`;
  const stage = resolve(root, `.staging-${randomUUID()}`), target = resolve(root, name);
  await mkdir(root, { recursive: true });
  try {
    definition = await completePublicationSource(directory, definition);
    await copyPublication(directory, stage, definition);
    definition = await publishBusinessLock(directory, stage, definition);
    await writeFile(resolve(stage, 'worka-note.json'), JSON.stringify(definition, null, 2));
    for (const file of ['worka-note.json', ...definition.files]) {
      const content = await readFile(resolve(stage, file));
      if (content.length <= 2 * 1024 * 1024 && !content.includes(0)) warnings.push(...scanText(file, content.toString('utf8')));
    }
    await rename(stage, target);
  } finally { await rm(stage, { recursive: true, force: true }); }
  service.core.dependencies.source('skills');
  return { directory: target, skillId: `extracted:${name}`, warnings };
}
