import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BYTES_PER_ESTIMATED_TOKEN, CORE_TOKEN_CAP, PREFERENCE_TOKEN_CAP, hasMemoryBody } from './attention-preferences';
import { parseCompactMemory, writeCompactMemory, type CompactSourceDetail } from './memory-compact';

export const DAYDREAM_SCHEDULE_ID = 'workbench:daydream';
export const MEMORY_GUIDE_PATH = fileURLToPath(new URL('../docs/file-memory.md', import.meta.url));
export const USER_MEMORY_DATA_GUIDANCE = '便笺是业务数据的唯一来源：不要把便笺中的金额、截止日期、状态或其他当前字段复制到记忆；即使这些值由用户在聊天中亲口陈述或纠正，也只记有来源的便笺指针及其用途，实际值按需查阅便笺。已有的此类副本也应移除。';
export const EMPTY_MEMORY_CORE = '# 长期记忆\n\n## 偏好与约定\n\n## 常用经验\n\n## 主题\n';
export const EMPTY_SOUL_DOCUMENT = '# 灵魂与相处默契\n';
export const EMPTY_PREFERENCES_TOPIC = '# 沟通、工作与提醒偏好\n';
export const EMPTY_MEMORY_INBOX = '# 待归并记忆摘记\n';
/** Per-file code-point caps derived from the <= 1,200 / <= 1,500 token caps so compaction warns before truncation. */
export const SOUL_CODE_POINT_BUDGET = 2_400;
export const PREFERENCES_CODE_POINT_BUDGET = Math.round(PREFERENCE_TOKEN_CAP * BYTES_PER_ESTIMATED_TOKEN);
export const CORE_CODE_POINT_BUDGET = Math.round(CORE_TOKEN_CAP * BYTES_PER_ESTIMATED_TOKEN);
export const INBOX_CODE_POINT_BUDGET = 1_200;
export const INBOX_ITEM_MAX_CODE_POINTS = 360;
const MAX_INBOX_LINES = 160;
export const MEMORY_READ_MAX_CODE_POINTS = 32_000;

export interface MemoryScope { sessionId: string; desktopId?: string; noteId?: string; workspaceId?: string; cwd?: string }
export type Fingerprints = Record<string, string>;
export type MemoryReadResult = { files: string[]; path?: undefined; content?: undefined } | { path: string; content: string; files?: undefined };
export type MemoryWriteInputItem = {
  path: string;
  content?: string;
  edits?: readonly { old: string; new: string }[];
  delete?: boolean;
  sessionId?: string;
  messageId?: string;
};
export type MemoryWriteResult = { written: string[]; deleted: string[] };
export type MemorySessionEvidence = {
  humanMessages: ReadonlyMap<string, { text: string; time?: number }>;
  allMessageIds: ReadonlySet<string>;
  defaultHumanMessageId?: string;
};

function normalizeMemoryRelPath(raw: string): string {
  let normalized = raw.trim().replace(/^\/+/u, '');
  if (normalized === 'soul') normalized = 'soul.md';
  if (normalized === 'inbox') normalized = 'inbox.md';
  if (normalized !== 'core.md' && normalized !== 'soul.md' && normalized !== 'inbox.md' && !normalized.startsWith('topics/') && !normalized.includes('/')) {
    normalized = `topics/${normalized.endsWith('.md') ? normalized : `${normalized}.md`}`;
  }
  return normalized;
}

export function normalizeCitationMessageId(sessionId: string, rawMessageId: string): string {
  const clean = rawMessageId.trim();
  return /^#?\d+$/u.test(clean) ? `message:${sessionId}:${clean.replace(/^#/u, '')}` : clean;
}

function validMemoryReadRelPath(relPath: string): boolean {
  if (relPath === 'core.md' || relPath === 'soul.md' || relPath === 'inbox.md') return true;
  const parts = relPath.split('/');
  return parts[0] === 'topics'
    && parts.length >= 2
    && parts.at(-1)!.endsWith('.md')
    && parts.slice(1).every(part => Boolean(part) && !part.startsWith('.') && !/[\\:\u0000-\u001f]/u.test(part));
}

function parseInboxBodyLines(raw: string): string[] {
  return raw
    .split(/\r?\n/u)
    .map(line => line.trim())
    .filter(line => Boolean(line) && !/^#{1,6}\s/u.test(line));
}

export function stripInboxProvenance(line: string): string {
  return line
    .replace(/^\s*[-*+]\s+/u, '')
    .replace(/（\[来源[^\n）]*\]\([^)\s]+\)）$/u, '')
    .trim();
}

/** Render newest inbox items first-priority within `budget` after stripping bulky session provenance URLs. */
export function formatInboxForContext(raw: string, budget = INBOX_CODE_POINT_BUDGET): string {
  const cleanLines = parseInboxBodyLines(raw)
    .map(stripInboxProvenance)
    .filter(Boolean)
    .map(fact => `- ${fact}`);
  if (!cleanLines.length) return '';
  const chosenReverse: string[] = [];
  let used = 0;
  for (let i = cleanLines.length - 1; i >= 0; i--) {
    const line = cleanLines[i]!;
    const points = Array.from(line);
    const sepCost = chosenReverse.length > 0 ? 1 : 0;
    if (used + sepCost + points.length <= budget) {
      chosenReverse.push(line);
      used += sepCost + points.length;
      continue;
    }
    if (chosenReverse.length === 0) {
      chosenReverse.push(`${points.slice(0, Math.max(1, budget - 1)).join('')}…`);
    }
    break;
  }
  const omitted = cleanLines.length - chosenReverse.length;
  const ordered = chosenReverse.reverse();
  if (omitted > 0) {
    ordered.unshift(`[较早 ${omitted} 条待归并摘记已省略；按需读取 inbox.md]`);
  }
  return ordered.join('\n');
}

function normalizeRememberFacts(raw: string): string[] {
  const out: string[] = [];
  for (const part of raw.split(/\r?\n/u)) {
    const cleaned = part.replace(/^\s*[-*+]\s+/u, '').replace(/\s+/gu, ' ').trim();
    if (!cleaned || /^#{1,6}\s/u.test(cleaned)) continue;
    const points = Array.from(cleaned);
    out.push(points.length <= INBOX_ITEM_MAX_CODE_POINTS ? cleaned : `${points.slice(0, INBOX_ITEM_MAX_CODE_POINTS).join('')}…`);
  }
  return out;
}

/** Files remain authoritative; preferences + core index are cached by stat signature. */
export class FileMemory {
  readonly root: string;
  private readonly cache = new Map<string, { signature: string; text: string; body: string }>();
  private inboxQueue: Promise<void> = Promise.resolve();
  constructor(dataRoot: string) {
    this.root = resolve(dataRoot, 'memory');
  }

  async initialize(): Promise<void> {
    for (const name of ['', 'topics', 'archive']) await mkdir(resolve(this.root, name), { recursive: true, mode: 0o700 });
    for (const [name, text] of Object.entries({
      'core.md': EMPTY_MEMORY_CORE,
      'soul.md': EMPTY_SOUL_DOCUMENT,
      'topics/preferences.md': EMPTY_PREFERENCES_TOPIC,
    })) {
      try { await writeFile(resolve(this.root, name), text, { flag: 'wx', mode: 0o600 }); }
      catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'EEXIST' && code !== 'EISDIR') throw error;
      }
    }
  }

  private preferencesContext(): string {
    return this.entry('topics/preferences.md', PREFERENCES_CODE_POINT_BUDGET, true)?.text ?? '';
  }

  private inboxEntry(): { text: string; body: string } | undefined {
    const path = resolve(this.root, 'inbox.md');
    try {
      const stat = statSync(path, { bigint: true });
      const signature = `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${INBOX_CODE_POINT_BUDGET}:inbox`;
      let cached = this.cache.get('inbox.md');
      if (cached?.signature !== signature) {
        const raw = readFileSync(path, 'utf8');
        const body = formatInboxForContext(raw, INBOX_CODE_POINT_BUDGET);
        cached = { signature, text: body ? `文件 ${path}\n${body}` : '', body };
        this.cache.set('inbox.md', cached);
      }
      return cached.text ? { text: cached.text, body: cached.body } : undefined;
    } catch {
      this.cache.delete('inbox.md');
      return;
    }
  }

  /** Optional persona & rapport document (`<dataRoot>/memory/soul.md`) for Home, cached by stat signature. */
  soulContext(): string {
    return this.entry('soul.md', SOUL_CODE_POINT_BUDGET, true)?.body ?? '';
  }

  /** Current formatted `inbox.md` block for session-epoch snapshotting without re-busting active sessions. */
  inboxContext(forHome = false): string {
    const entry = this.inboxEntry();
    return entry ? (forHome ? entry.body : entry.text) : '';
  }

  coreContext(options?: { inbox?: string }): string {
    const core = this.entry('core.md', CORE_CODE_POINT_BUDGET, true);
    const prefs = this.preferencesContext();
    const inbox = options?.inbox !== undefined ? options.inbox : (this.inboxEntry()?.text ?? '');
    if (!core && !prefs && !inbox) return '';
    return [
      ...(prefs ? [`用户常设指令与行事准则（topics/preferences.md）：\n${prefs}`] : []),
      ...(core ? [`Worka 记忆索引（core.md，参考资料）：\n${core.text}`] : []),
      ...(inbox ? [`近期记忆摘记（inbox.md，待夜间归并）：\n${inbox}`] : []),
    ].join('\n\n');
  }

  /** Prompt-only preferences + `core.md` index for Home (reads/writes memory via `memory.read` and `memory.write`). */
  homeContext(options?: { inbox?: string }): string {
    const prefs = this.entry('topics/preferences.md', PREFERENCES_CODE_POINT_BUDGET, true)?.body ?? '';
    const core = this.entry('core.md', CORE_CODE_POINT_BUDGET, true)?.body ?? '';
    const inbox = options?.inbox !== undefined ? options.inbox : (this.inboxEntry()?.body ?? '');
    if (!prefs && !core && !inbox) return '';
    return [
      ...(prefs ? [`用户常设指令与行事准则（topics/preferences.md）：\n${prefs}`] : []),
      ...(core ? [`Worka 记忆索引（core.md，参考资料）：\n${core}`] : []),
      ...(inbox ? [`近期记忆摘记（inbox.md，待夜间归并）：\n${inbox}`] : []),
      '详细主题按需调用 workbench 的 memory.read({path:"topics/..."}) 读取（省略 path 列出全部记忆文件）；用户交代规矩、要求记住/更正/忘掉或从交互中明确提炼出长期处事准则与默契时，调用 memory.write 更新 topics/preferences.md 或 soul.md。本轮从对话、拍板取舍或便笺新获知跨会话仍成立的准则、偏好观察或背景事实时，可在回复末尾附 <worka:remember>结论前置的准则或事实（勿写本会话）</worka:remember> 供夜间归并。',
    ].join('\n\n');
  }

  context(_scope: MemoryScope, options?: { inbox?: string }): string {
    const core = this.coreContext(options);
    if (!core) return '';
    return [
      core,
      `详细经验按需读取 ${resolve(this.root, 'core.md')} 中的主题链接（文件工具或 workbench 的 memory.read），显式更新记忆调用 memory.write，顺手摘记跨会话新事实在回复末尾附 <worka:remember>…</worka:remember>；规则见 ${MEMORY_GUIDE_PATH}。`,
    ].join('\n');
  }

  private enqueueInbox<T>(op: () => Promise<T>): Promise<T> {
    const next = this.inboxQueue.catch(() => {}).then(op);
    this.inboxQueue = next.then(() => {}, () => {});
    return next;
  }

  /** Append lightweight `<worka:remember>` captures to `<dataRoot>/memory/inbox.md` with session provenance. */
  appendInbox(items: readonly { text: string; sessionId: string; seq?: number }[]): Promise<string[]> {
    const prepared: Array<{ fact: string; line: string }> = [];
    for (const item of items) {
      const sid = item.sessionId.trim();
      if (!sid) continue;
      const seqLabel = typeof item.seq === 'number' && Number.isSafeInteger(item.seq) && item.seq >= 0 ? ` #${item.seq}` : '';
      const cite = `（[来源${seqLabel}](/~/session/${encodeURIComponent(sid)})）`;
      for (const fact of normalizeRememberFacts(item.text)) {
        prepared.push({ fact, line: `- ${fact}${cite}` });
      }
    }
    if (!prepared.length) return Promise.resolve([]);
    return this.enqueueInbox(async () => {
      await mkdir(this.root, { recursive: true, mode: 0o700 });
      const inboxPath = resolve(this.root, 'inbox.md');
      const existingRaw = await readFile(inboxPath, 'utf8').catch(error => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
        throw error;
      });
      const existingLines = parseInboxBodyLines(existingRaw);
      const seenFacts = new Set(existingLines.map(stripInboxProvenance));
      const added: string[] = [];
      for (const { fact, line } of prepared) {
        if (seenFacts.has(fact)) continue;
        seenFacts.add(fact);
        existingLines.push(line);
        added.push(line);
      }
      if (!added.length) return [];
      await this.replaceInboxLines(inboxPath, existingLines.slice(-MAX_INBOX_LINES));
      return added;
    });
  }

  private async replaceInboxLines(inboxPath: string, lines: string[], signal?: AbortSignal) {
    const tmpPath = resolve(this.root, `.inbox.${randomUUID()}.tmp`);
    try {
      await writeFile(tmpPath, `${EMPTY_MEMORY_INBOX}\n${lines.join('\n')}\n`, { mode: 0o600, signal });
      signal?.throwIfAborted();
      await rename(tmpPath, inboxPath);
    } catch (error) {
      await rm(tmpPath, { force: true });
      throw error;
    }
  }

  /** Read pending `<worka:remember>` lines from `<dataRoot>/memory/inbox.md` for nightly daydream consolidation. */
  async readInboxLines(): Promise<string[]> {
    const inboxPath = resolve(this.root, 'inbox.md');
    try {
      const st = await lstat(inboxPath);
      if (!st.isFile() || st.isSymbolicLink()) return [];
      return parseInboxBodyLines(await readFile(inboxPath, 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  }

  /** Atomically remove only the inbox lines acknowledged by daydream, preserving concurrent captures. */
  acknowledgeInboxLines(consumed: Iterable<string>, signal?: AbortSignal): Promise<number> {
    const consumedSet = new Set(consumed);
    if (!consumedSet.size) return Promise.resolve(0);
    return this.enqueueInbox(async () => {
      const inboxPath = resolve(this.root, 'inbox.md');
      let existingLines: string[];
      try {
        existingLines = parseInboxBodyLines(await readFile(inboxPath, { encoding: 'utf8', signal }));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
        throw error;
      }
      signal?.throwIfAborted();
      const remaining = existingLines.filter(line => !consumedSet.has(line));
      const removed = existingLines.length - remaining.length;
      if (!removed) return 0;
      if (!remaining.length) {
        await rm(inboxPath, { force: true });
        this.cache.delete('inbox.md');
      } else {
        await this.replaceInboxLines(inboxPath, remaining, signal);
      }
      return removed;
    });
  }

  /** Jailed read-only file listing and content lookup strictly under `<dataRoot>/memory/`. */
  async readDocument(requestedPath?: string): Promise<MemoryReadResult> {
    const trimmed = requestedPath?.trim() ?? '';
    if (!trimmed) {
      const files = await listMemoryFiles(this.root).catch(() => [] as string[]);
      if (this.soulContext() && !files.includes('soul.md')) {
        files.push('soul.md');
      }
      if (this.inboxEntry() && !files.includes('inbox.md')) {
        files.push('inbox.md');
      }
      files.sort();
      return { files };
    }
    const normalized = normalizeMemoryRelPath(trimmed);
    if (!validMemoryReadRelPath(normalized)) {
      throw new Error('只能读取 core.md、soul.md、inbox.md 或 topics/<name>.md');
    }
    let canonicalRoot: string;
    try { canonicalRoot = await realpath(this.root); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('记忆目录尚未建立');
      throw error;
    }
    const candidate = resolve(canonicalRoot, normalized);
    if (!candidate.startsWith(canonicalRoot + sep)) {
      throw new Error('记忆路径越界');
    }
    let st;
    try { st = await lstat(candidate); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(`找不到记忆文件：${normalized}`);
      throw error;
    }
    if (!st.isFile() || st.isSymbolicLink()) {
      throw new Error('记忆路径必须是普通文件');
    }
    const canonicalFile = await realpath(candidate);
    const rel = relative(canonicalRoot, canonicalFile).split(sep).join('/');
    if (!canonicalFile.startsWith(canonicalRoot + sep) || !validMemoryReadRelPath(rel)) {
      throw new Error('记忆路径越界');
    }
    const raw = await readFile(canonicalFile, 'utf8');
    const points = Array.from(raw);
    const content = points.length <= MEMORY_READ_MAX_CODE_POINTS
      ? raw
      : `${points.slice(0, MEMORY_READ_MAX_CODE_POINTS).join('')}\n[超出 ${MEMORY_READ_MAX_CODE_POINTS} 个 Unicode 码点，余文已省略]`;
    return { path: rel, content };
  }

  /** Validate and commit memory writes immediately through the shared compact writer (`parseCompactMemory` + `writeCompactMemory`). */
  async writeDocuments(
    items: readonly MemoryWriteInputItem[],
    options: {
      caller: { kind: 'user' } | { kind: 'agent'; sessionId?: string };
      resolveSessionEvidence?: (sessionId: string, explicitMessageIds: readonly string[]) => Promise<MemorySessionEvidence>;
      signal?: AbortSignal;
    },
  ): Promise<MemoryWriteResult> {
    if (!items.length) throw new Error('至少需要一项记忆写入');
    await this.initialize();
    const normalizedItems = items.map(item => ({ ...item, path: normalizeMemoryRelPath(item.path) }));
    const touchesSoul = normalizedItems.some(item => item.path === 'soul.md');
    const existing = await memoryFingerprints(this.root, ['topics'], touchesSoul ? ['core.md', 'soul.md'] : ['core.md']);
    const pathsToLoad = new Set<string>(['core.md', 'topics/preferences.md', ...(touchesSoul ? ['soul.md'] : [])]);
    for (const item of normalizedItems) {
      if (Object.hasOwn(existing, item.path)) pathsToLoad.add(item.path);
    }
    const files: Record<string, string> = {};
    for (const rel of pathsToLoad) {
      if (!Object.hasOwn(existing, rel)) continue;
      const raw = await readFile(resolve(this.root, rel), 'utf8');
      files[rel] = raw;
      existing[rel] = createHash('sha256').update(raw).digest('hex');
    }

    const sources: CompactSourceDetail[] = [];
    const processed: string[] = [];
    const rawWrites: Array<Record<string, unknown>> = [];

    if (options.caller.kind === 'user') {
      sources.push({ id: '1', file: '1', caller: 'user' });
      processed.push('1');
      for (const item of normalizedItems) {
        rawWrites.push({
          path: item.path,
          ...(item.delete ? { delete: true } : item.edits ? { edits: item.edits } : { content: item.content }),
          sourceIds: ['1'],
        });
      }
    } else {
      const callerSessionId = options.caller.sessionId?.trim();
      if (!callerSessionId) throw new Error('缺少调用会话身份');
      const requestedMidsBySession = new Map<string, Set<string>>();
      for (const item of normalizedItems) {
        const sid = item.sessionId?.trim() || callerSessionId;
        let set = requestedMidsBySession.get(sid);
        if (!set) { set = new Set(); requestedMidsBySession.set(sid, set); }
        if (item.messageId?.trim()) set.add(normalizeCitationMessageId(sid, item.messageId));
      }
      const sourceIdBySession = new Map<string, string>();
      const evidenceBySession = new Map<string, MemorySessionEvidence>();
      let seq = 0;
      for (const [sid, mids] of requestedMidsBySession) {
        const sourceId = String(++seq);
        sourceIdBySession.set(sid, sourceId);
        processed.push(sourceId);
        const evidence: MemorySessionEvidence = options.resolveSessionEvidence
          ? await options.resolveSessionEvidence(sid, [...mids])
          : { humanMessages: new Map(), allMessageIds: new Set<string>() };
        evidenceBySession.set(sid, evidence);
        sources.push({
          id: sourceId,
          file: sourceId,
          sessionId: sid,
          hasHumanMessage: evidence.humanMessages.size > 0,
          humanMessages: evidence.humanMessages,
          allMessageIds: evidence.allMessageIds,
        });
      }
      for (const item of normalizedItems) {
        const sid = item.sessionId?.trim() || callerSessionId;
        const sourceId = sourceIdBySession.get(sid)!;
        const evidence = evidenceBySession.get(sid)!;
        const resolvedMid = item.messageId?.trim()
          ? normalizeCitationMessageId(sid, item.messageId)
          : (item.path === 'topics/preferences.md' && sid === callerSessionId ? evidence.defaultHumanMessageId : undefined);
        rawWrites.push({
          path: item.path,
          ...(item.delete ? { delete: true } : item.edits ? { edits: item.edits } : { content: item.content }),
          sourceIds: [sourceId],
          ...(resolvedMid ? { citations: [{ sourceId, messageId: resolvedMid }] } : {}),
        });
      }
    }

    const plan = parseCompactMemory(JSON.stringify({ processed, writes: rawWrites }), {
      sources,
      files,
      existing,
      pending: [],
    });
    if (!plan || plan.writes.length !== normalizedItems.length) {
      throw new Error('记忆写入未通过校验：仅允许写入 core.md、soul.md 与 topics/<name>.md（单文件上限以内），不能删除 core.md、soul.md 或 topics/preferences.md，且 core.md 的主题链接必须存在');
    }
    await writeCompactMemory(
      this.root,
      existing,
      plan.writes,
      options.signal ?? new AbortController().signal,
      new Set(Object.keys(files)),
    );
    return {
      written: plan.writes.filter(w => !w.delete).map(w => w.path),
      deleted: plan.writes.filter(w => w.delete).map(w => w.path),
    };
  }

  private entry(name: string, budget: number, skipSkeleton = false): { text: string; body: string } | undefined {
    const path = resolve(this.root, name);
    try {
      const stat = statSync(path, { bigint: true });
      const signature = `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${budget}:${skipSkeleton ? 1 : 0}`;
      let cached = this.cache.get(name);
      if (cached?.signature !== signature) {
        const raw = readFileSync(path, 'utf8');
        if (skipSkeleton && !hasMemoryBody(raw)) {
          cached = { signature, text: '', body: '' };
        } else {
          const points = Array.from(raw.trim());
          const body = points.slice(0, budget).join('') + (points.length > budget ? `\n[超出 ${budget} 个 Unicode 码点，余文已省略；请按需读取 ${path}]` : '');
          cached = { signature, text: body ? `文件 ${path}\n${body}` : '', body };
        }
        this.cache.set(name, cached);
      }
      return cached.text ? { text: cached.text, body: cached.body } : undefined;
    } catch {
      this.cache.delete(name);
      return; // Optional missing/unreadable memory is not model context or stale cache.
    }
  }

  fingerprints(): Promise<Fingerprints> { return memoryFingerprints(this.root); }
}

/** List regular `.md` memory file paths without reading or hashing file contents. */
export async function listMemoryFiles(root: string, directories = ['topics'], entries = ['core.md']): Promise<string[]> {
  const names: string[] = [];
  for (const name of entries) {
    try {
      const st = await lstat(resolve(root, name));
      if (st.isFile() && !st.isSymbolicLink()) names.push(name);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  const walk = async (directory: string) => {
    const items = await readdir(resolve(root, directory), { withFileTypes: true }).catch(error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    });
    for (const entry of items.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name.startsWith('.')) continue;
      const name = `${directory}/${entry.name}`;
      if (entry.isDirectory()) await walk(name);
      else if (entry.isFile() && entry.name.endsWith('.md')) names.push(name);
    }
  };
  for (const name of directories) await walk(name);
  return names;
}

/** Hashes of the memory files daydream organizes, by path inside the memory folder. */
export async function memoryFingerprints(root: string, directories = ['topics'], entries = ['core.md']): Promise<Fingerprints> {
  const result: Fingerprints = {};
  for (const name of await listMemoryFiles(root, directories, entries)) {
    result[name] = createHash('sha256').update(await readFile(resolve(root, name))).digest('hex');
  }
  return result;
}

export function changedMemory(before: Fingerprints, after: Fingerprints): string[] {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(name => before[name] !== after[name]).sort();
}
