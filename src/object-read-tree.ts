import { compactCapabilities } from './capability-discovery';
import { memberNoteId } from './worka-objects';
import { searchObjectText, type ObjectSearchMatch } from './object-tree-search';
import { posix } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import type { ToolExecutionResult } from '@deepseek-ai/dsh-tools';
import type { DispatchServices } from './dispatch/types';
import type { Caller } from './application/contracts';
import type { NoteRecord, RecordSnapshot } from './core/types';
import type { SkillConnectionRecord } from './skill-connection-model';
import { sourceFileEntries, sourceFileEntry, sourceTextFile } from './updates/source-tree';
import { agentMethodDenial } from './agent-grants';
import { sessionAgentGrants } from './agent-runtime';
import { sessionParentId } from './service-helpers';

export const OBJECT_TREE_ROOT = '/worka';
export const OBJECT_TREE_GUIDE = '工作台只读文件树：用原生 glob {path:"/worka",pattern:"**/*"}、read {file_path:"/worka/..."}、grep {path:"/worka",pattern:"..."}。文件树限制在当前桌面；文件不是可写磁盘目录。目录过大时缩小 path，运行历史用 run.list 分页。业务查询/动作使用 call；文件读取不执行业务查询。';
export type ObjectReadHost = Pick<DispatchServices, 'core' | 'engine' | 'dispatch' | 'skillConnections' | 'workspaceRoot'>;
export type ObjectReadResult = { path: string; offset: number; lines: Array<{number: number; text: string}>; totalLines: number } | { root: string; paths: string[] } | { matches: ObjectSearchMatch[] };
type Entry = { path: string; authority: string; read(): Promise<string> };
const MAX_DIRECTORY_FILES = 512;
const MAX_SEARCH_BYTES = 8 * 1024 * 1024;
class BinarySourceFile extends Error {}
type Access = Awaited<ReturnType<typeof scope>>;
type Selection = { root: string; exact?: boolean; deep?: boolean; signal?: AbortSignal; match?: (path: string) => boolean };
const json = (value: unknown) => JSON.stringify(value, null, 2);
const segment = (value: string) => encodeURIComponent(value);
const within = (path: string, root: string) => path === root || path.startsWith(root + '/');

/** Reserved virtual namespace, including Windows and relative aliases. Never fall back to disk. */
export function objectTreePath(input: string, cwd = '/'): string | undefined {
  const portable = (value: string) => value.replace(/\\/g, '/').replace(/^[a-z]:/i, '');
  let raw = portable(input), base = portable(cwd);
  // URI spellings and escaped separators cannot turn a reserved path into an OS read.
  if (/^file:/i.test(raw)) raw = raw.replace(/^file:\/*/i, '/');
  let decoded = raw;
  try { decoded = decodeURIComponent(raw); } catch { /* invalid escapes are checked below if reserved */ }
  const resolved = posix.resolve(base, raw);
  const reserved = within(resolved.toLowerCase(), OBJECT_TREE_ROOT) || within(posix.resolve(base, decoded).toLowerCase(), OBJECT_TREE_ROOT) || within(raw.toLowerCase(), OBJECT_TREE_ROOT) || (!raw.startsWith('/') && within(posix.resolve(base).toLowerCase(), OBJECT_TREE_ROOT));
  if (!reserved) return undefined;
  if (/^file:/i.test(input) || raw.includes('\0') || raw.split('/').some(part => part === '..' || /^(?:%2e){1,2}$/i.test(part)) || !within(resolved, OBJECT_TREE_ROOT)) throw new Error('工作台文件路径必须使用 /worka 下的规范路径');
  return resolved;
}

async function scope(service: ObjectReadHost, caller: Caller) {
  if (caller.kind !== 'agent' || !caller.sessionId) throw new Error('工作台文件树需要已登记的原生会话');
  const grants = await sessionAgentGrants(service.core, caller.sessionId);
  let id: string | undefined = caller.sessionId;
  const seen = new Set<string>();
  let desktopId: string | undefined, connectionId: string | undefined;
  while (id && !seen.has(id)) {
    seen.add(id);
    const session = (await service.core.getSession(id))?.value;
    if (!session) throw new Error('工作台文件树会话不存在');
    desktopId ??= session.desktopId ?? (session.noteId ? (await service.core.getNote(session.noteId))?.value.desktopId : undefined);
    connectionId ??= session.skillConnectionId;
    id = sessionParentId(session);
  }
  if (id) throw new Error('工作台会话父链无效');
  const allows = (method: string, noteId: string) => grants.every(grant => !agentMethodDenial(grant, method, { noteId }));
  return { desktopId, connectionId, allows, stamp: json({ desktopId, connectionId, grants }) };
}

function allowsNoteSource(access: Access, note: NoteRecord): boolean {
  return !!access.desktopId && note.desktopId === access.desktopId
    && access.allows('code.get', note.id);
}

/** An explicit RPC source read uses the same live object scope as the virtual file tree. */
export async function noteSourceAuthority(service: ObjectReadHost, caller: Caller, noteId: string, requireSource = true) {
  const note = (await service.core.getNote(noteId))?.value;
  const access = caller.kind === 'agent' ? await scope(service, caller) : undefined;
  if (!note || requireSource && !note.codePath || access && !allowsNoteSource(access, note)) throw new Error('源码不存在或不属于当前桌面');
  return { directory: note.codePath, stamp: access?.stamp };
}

/** Decode an object ID only after matching a canonical virtual segment; it never becomes an OS path. */
function objectId(part: string | undefined): string | undefined {
  if (!part) return;
  try { const id = decodeURIComponent(part); return segment(id) === part ? id : undefined; } catch { return; }
}
function selected(path: string, selection: Selection): boolean {
  return selection.exact ? path === selection.root : within(path, selection.root);
}
function intersects(path: string, selection: Selection): boolean {
  return within(path, selection.root) || within(selection.root, path);
}
function addEntry(entries: Entry[], selection: Selection, path: string, read: () => Promise<unknown>, authority: string) {
  if (selected(path, selection) && (!selection.match || selection.match(path))) entries.push({ path, authority, read: async () => json(await read()) });
}
async function memberEntries(service: ObjectReadHost, caller: Caller, access: Access, relation: SkillConnectionRecord & { revision: string }, selection: Selection): Promise<Entry[]> {
  const entries: Entry[] = [], id = memberNoteId(relation.id);
  const root = `/worka/desks/${segment(relation.desktopId ?? 'unassigned')}/notes/${segment(id)}`;
  if (relation.archived || !intersects(root, selection) || !access.allows('connection.get', id) || await service.core.getNote(id)) return entries;
  const call = (name: string) => service.dispatch('call', { noteId: id, kind: 'query', name }, caller);
  const add = (name: string, read: () => Promise<unknown>) =>
    addEntry(entries, selection, `${root}/${name}`, read, `connection:${relation.id}:${relation.revision}`);
  add('meta.json', () => call('get'));
  add('contract.json', async () => ({ id, kind: 'note', members: true, queries: ['get', 'members', 'bindings'],
    actions: access.allows('connection.update', id) ? [{ name: 'update', input: '{baseRevision,change}' }] : [] }));
  add('state.json', () => call('bindings'));
  return entries;
}
async function noteEntries(service: ObjectReadHost, caller: Caller, access: Access, row: RecordSnapshot<NoteRecord>, selection: Selection): Promise<Entry[]> {
  const entries: Entry[] = [], note = row.value;
  const root = `/worka/desks/${segment(note.desktopId!)}/notes/${segment(note.id)}`;
  if (note.desktopId !== access.desktopId || !intersects(root, selection)) return entries;
  const authority = json({ noteId: note.id, desktopId: note.desktopId, stateRef: note.stateRef, codePath: note.codePath });
  const add = (path: string, read: () => Promise<unknown>) => addEntry(entries, selection, path, read, authority);
  if (access.allows('note.read', note.id)) {
    add(`${root}/state.json`, () => service.dispatch('note.read', { noteId: note.id }, caller));
    add(`${root}/meta.json`, async () => ({ id: note.id, name: note.name, purpose: note.purpose, revision: row.revision, codeVersion: note.codeVersion }));
  }
  if (access.allows('note.describe', note.id)) add(`${root}/contract.json`, () => service.dispatch('note.describe', { noteId: note.id }, caller));
  const runRoot = `${root}/runs`;
  if (access.allows('run.get', note.id) && intersects(runRoot, selection) && (selection.exact || selection.deep && within(selection.root, runRoot))) {
    if (selection.exact || selection.root.startsWith(runRoot + '/')) {
      const name = selection.root.slice(runRoot.length + 1);
      const id = name.endsWith('.json') ? objectId(name.slice(0, -5)) : undefined;
      const run = id ? await service.core.getExecutionMeta(id) : undefined;
      if (run?.value.noteId === note.id) add(`${runRoot}/${segment(run.key)}.json`, () => service.dispatch('run.get', { runId: run.key }, caller));
    } else {
      const page = await service.core.queryExecutionMeta({ noteId: note.id, limit: MAX_DIRECTORY_FILES });
      if (page.nextCursor) throw new Error('运行目录超过枚举预算；请用 run.list 的 limit/cursor 分页，或按已知运行路径读取');
      for (const run of page.rows) add(`${runRoot}/${segment(run.key)}.json`, () => service.dispatch('run.get', { runId: run.key }, caller));
    }
  }
  const codeRoot = `${root}/code`;
  if (allowsNoteSource(access, note) && service.engine && note.codePath && intersects(codeRoot, selection) && (selection.deep || selection.exact)) {
    const files = selection.exact
      ? [await sourceFileEntry(note.codePath, selection.root.slice(codeRoot.length + 1))].filter(file => file !== undefined)
      : await sourceFileEntries(note.codePath, MAX_DIRECTORY_FILES, selection.signal, selection.root.startsWith(codeRoot + '/') ? selection.root.slice(codeRoot.length + 1) : '',
        selection.match ? path => selection.match!(`${codeRoot}/${path}`) : undefined);
    for (const file of files) {
      const path = `${codeRoot}/${file.path}`;
      if (!selected(path, selection) || selection.match && !selection.match(path)) continue;
      entries.push({ path, authority, read: async () => {
        const text = await sourceTextFile(note.codePath!, file.path);
        if (text === undefined) throw new BinarySourceFile('源码文件不是 UTF-8 文本；请使用原生文件工具读取图片或二进制文件');
        return text;
      } });
    }
  }
  return entries;
}
/** Lightweight map by default. Deep discovery is explicit and never reads note state/source bodies. */
export async function objectTreeEntries(service: ObjectReadHost, caller: Caller, selection: Selection = { root: OBJECT_TREE_ROOT }): Promise<Entry[]> {
  selection.signal?.throwIfAborted();
  const access = await scope(service, caller);
  if (!access.desktopId) return [];
  const desktopRoot = `/worka/desks/${segment(access.desktopId)}/notes`;
  if (!intersects(desktopRoot, selection)) return [];
  const suffix = selection.root.startsWith(desktopRoot + '/') ? selection.root.slice(desktopRoot.length + 1) : '';
  const requestedNote = suffix ? objectId(suffix.split('/')[0]) : undefined;
  if (suffix && requestedNote === undefined) return [];
  if (requestedNote !== undefined) {
    const row = await service.core.getNote(requestedNote);
    if (row) return noteEntries(service, caller, access, row, selection);
    if (!requestedNote.startsWith('connection:')) return [];
    let id: string;
    try { id = decodeURIComponent(requestedNote.slice('connection:'.length)); } catch { return []; }
    if (memberNoteId(id) !== requestedNote) return [];
    const relation = await service.core.readRecord<SkillConnectionRecord>('connections', id);
    return relation?.value.schemaVersion === 2 && relation.value.desktopId === access.desktopId
      ? memberEntries(service, caller, access, { ...relation.value, revision: relation.revision }, selection) : [];
  }
  const entries: Entry[] = [];
  const collect = (values: Entry[]) => {
    entries.push(...values);
    if (selection.deep && entries.length > MAX_DIRECTORY_FILES) throw new Error('对象目录超过枚举预算；请缩小到一个便笺或具体文件');
  };
  // Connections are already a hot metadata directory; their member capability bodies are unnecessary here.
  for (const row of await service.core.listRecords<SkillConnectionRecord>('connections', { where: value => value.schemaVersion === 2 && value.desktopId === access.desktopId }))
    collect(await memberEntries(service, caller, access, { ...row.value, revision: row.revision }, selection));
  for (const row of await service.core.listNotes({ desktopId: access.desktopId, includeArchived: true })) {
    selection.signal?.throwIfAborted();
    collect(await noteEntries(service, caller, access, row, selection));
  }
  return entries.sort((a, b) => a.path.localeCompare(b.path));
}

export async function objectTreeMap(service: ObjectReadHost, sessionId: string): Promise<string> {
  const caller = { kind: 'agent' as const, sessionId };
  const before = await scope(service, caller);
  const revision = before.connectionId ? (await service.skillConnections.get(before.connectionId)).revision : undefined;
  const entries = await objectTreeEntries(service, caller);
  const paths = entries.map(entry => entry.path);
  if (before.desktopId) for (const { value: note } of await service.core.listNotes({ desktopId: before.desktopId, includeArchived: true })) {
    if (note.desktopId !== before.desktopId) continue;
    const root = `/worka/desks/${segment(before.desktopId)}/notes/${segment(note.id)}`;
    if (note.codePath && allowsNoteSource(before, note)) paths.push(`${root}/code/`);
    if (before.allows('run.get', note.id)) paths.push(`${root}/runs/`);
  }
  const after = await scope(service, caller);
  if (before.stamp !== after.stamp || (after.connectionId && (await service.skillConnections.get(after.connectionId)).revision !== revision)) return `${OBJECT_TREE_GUIDE}\n授权在读取地图期间已变化；请重新枚举。`;
  return `${OBJECT_TREE_GUIDE}\n${paths.sort((a, b) => a.localeCompare(b)).join('\n')}`;
}

/** Reauthorize only this path after reading. Unrelated objects never participate in admission. */
async function readEntry(service: ObjectReadHost, caller: Caller, entry: Entry): Promise<string> {
  const before = await scope(service, caller);
  const text = await entry.read();
  const current = (await objectTreeEntries(service, caller, { root: entry.path, exact: true })).find(row => row.path === entry.path);
  if ((await scope(service, caller)).stamp !== before.stamp || !current || current.authority !== entry.authority)
    throw new Error('对象授权或文件已变化，请重新读取');
  return text;
}

async function executeObjectReadInner(service: ObjectReadHost, caller: Caller, name: string, args: Record<string, unknown>, path: string, signal?: AbortSignal): Promise<ObjectReadResult> {
  signal?.throwIfAborted();
  const allowed = name === 'read' ? ['file_path', 'offset', 'limit'] : name === 'glob' ? ['path', 'pattern'] : ['path', 'pattern', 'include'];
  if (Object.keys(args).some(key => !allowed.includes(key))) throw new Error('虚拟文件工具不支持这些选项：' + Object.keys(args).filter(key => !allowed.includes(key)).join(', '));
  if (name === 'read') {
    const entry = (await objectTreeEntries(service, caller, { root: path, exact: true, signal }))[0];
    if (!entry) throw new Error('文件不存在或不属于当前桌面');
    const offset = args.offset ?? 1, limit = args.limit ?? 2000;
    if (!Number.isSafeInteger(offset) || Number(offset) < 1 || !Number.isSafeInteger(limit) || Number(limit) < 1) throw new Error('offset/limit 必须为正整数');
    const lines = (await readEntry(service, caller, entry)).split('\n');
    signal?.throwIfAborted();
    if (Number(offset) > lines.length) throw new Error('offset 超过文件行数');
    return { path, offset: Number(offset), totalLines: lines.length, lines: lines.slice(Number(offset) - 1, Number(offset) - 1 + Number(limit)).map((text, index) => ({ number: Number(offset) + index, text })) };
  }
  const pattern = String(args.pattern ?? '');
  if (!pattern) throw new Error('pattern 不能为空');
  if (typeof args.include === 'string' && args.include.startsWith('!')) throw new Error('include 不支持否定模式');
  const filter = name === 'glob' ? pattern : typeof args.include === 'string' ? args.include : undefined;
  const glob = filter === undefined ? undefined : filter.includes('/') ? filter : '**/' + filter;
  const match = glob === undefined ? undefined : (entryPath: string) => posix.matchesGlob(posix.relative(path, entryPath), glob);
  const entries = await objectTreeEntries(service, caller, { root: path, deep: true, signal, match });
  if (entries.length > MAX_DIRECTORY_FILES) throw new Error('对象目录超过枚举预算；请缩小到一个便笺或具体文件');
  if (name === 'glob') return { root: path, paths: entries.map(entry => entry.path) };
  const files: Array<{ path: string; text: string }> = [];
  let bytes = 0;
  for (const entry of entries) {
    signal?.throwIfAborted();
    try {
      const text = await readEntry(service, caller, entry);
      if ((bytes += Buffer.byteLength(text)) > MAX_SEARCH_BYTES) throw new Error('对象搜索正文超过读取预算；请缩小路径或 include');
      files.push({ path: entry.path, text });
    } catch (error) { if (!(error instanceof BinarySourceFile)) throw error; }
  }
  return { matches: await searchObjectText(pattern, files, signal) };
}

export async function executeObjectRead(service: ObjectReadHost, caller: Caller, name: string, args: Record<string, unknown>, path: string, signal?: AbortSignal): Promise<ObjectReadResult> {
  const before = await scope(service, caller);
  const relationRevision = before.connectionId ? (await service.skillConnections.get(before.connectionId)).revision : undefined;
  const result = await executeObjectReadInner(service, caller, name, args, path, signal);
  const after = await scope(service, caller);
  if (before.stamp !== after.stamp || (after.connectionId && (await service.skillConnections.get(after.connectionId)).revision !== relationRevision)) throw new Error('读取期间授权已变化，请重试');
  signal?.throwIfAborted();
  return result;
}

/** Real native read/glob/grep dispatch. No new model-facing read tools or disk mirror. */
export function installObjectReadTools(ctx: Context, service: ObjectReadHost): () => Promise<void> {
  return ctx.effect(function* (): Generator<() => unknown, void, void> {
    let active = true;
    const pending = new Set<Promise<unknown>>();
    yield ctx.on('tools/execute', async (exec, next): Promise<ToolExecutionResult> => {
      if (!['read', 'read_image', 'glob', 'grep', 'write', 'edit'].includes(exec.name)) return next();
      if (!exec.arguments || typeof exec.arguments !== 'object' || Array.isArray(exec.arguments)) return next();
      const args = exec.arguments as Record<string, unknown>;
      const raw = args.file_path ?? args.path;
      const cwd = exec.agent?.session.header?.cwd ?? service.workspaceRoot;
      // The namespace is lexical. Disk aliases and filesystem policy belong to DSH.
      const path = objectTreePath(typeof raw === 'string' ? raw : '.', cwd);
      if (!path) return next();
      if (!active) throw new Error('工作台文件树正在关闭');
      if (!['read', 'glob', 'grep'].includes(exec.name)) throw new Error('工作台对象文件树只读；写入必须使用工作台工具');
      let sessionId = exec.agent?.id;
      const seen = new Set<string>();
      while (sessionId && !(await service.core.getSession(sessionId))) {
        if (seen.has(sessionId)) throw new Error('原生会话父链无效');
        seen.add(sessionId);
        sessionId = (sessionId === exec.agent?.id ? exec.agent : ctx.agents?.list().find(agent => agent.id === sessionId))?.session.header?.parentSession;
      }
      if (!active) throw new Error('工作台文件树正在关闭');
      const work = executeObjectRead(service, { kind: 'agent', sessionId }, exec.name, args, path, exec.signal);
      pending.add(work);
      try {
        const value = await work;
        if (!active) throw new Error('工作台文件树已关闭');
        return { isError: false, value, content: ctx.tools?.get(exec.name, exec.agent)?.output.render(args, value) ?? [{ type: 'text', text: 'lines' in value ? value.lines.map(line => `${line.number}\t${line.text}`).join('\n') : 'paths' in value ? value.paths.join('\n') : value.matches.map(match => `${match.path}:${match.lineNumber}:${match.line}`).join('\n') }] };
      } finally { pending.delete(work); }
    }, { prepend: true });
    yield async () => { active = false; await Promise.allSettled([...pending]); };
  });
}
