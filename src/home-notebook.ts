import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import type { CoreStore } from './core/store';
import { activeHomeDesktop } from './home-settings';
import { RevisionConflictError } from './core/store-errors';
import { assistantTextParts, completedHomeMessages } from './home-notebook-final';
import { projectHomeNotebookText, type HomeNotebookBlock } from './home-notebook-text';
import { HomeTodos, normalizeHomeTodoInputs, type HomeTodoInput, type HomeTodoItem } from './home-todo';
import { userTimeZone } from './profile';
import { workaMarker, workaSource } from './message-source';

export const HOME_NOTEBOOK_LIMIT = 2 * 1024;
export const CONNECTION_NOTEBOOK_LIMIT = 4 * 1024;
export const homeNotebookKey = (desktopId: string) => `desktop-home-notebook:${desktopId}`;
export const connectionNotebookKey = (connectionId: string) => `connection-notebook:${connectionId}`;
export const homeNotebookReceivedKey = (sessionId: string) => `desktop-home-notebook-received:${sessionId}`;
export const objectNotebookReceivedKey = (sessionId: string, recordKey: string) =>
  recordKey.startsWith('desktop-home-notebook:')
    ? homeNotebookReceivedKey(sessionId)
    : `object-notebook-received:${sessionId}:${recordKey}`;
export const HOME_NOTEBOOK_CONTEXT_PREFIX = 'workbench/context/home-notebook/';

export type NotebookTarget = {
  kind: 'desktop' | 'connection';
  id: string;
  recordKey: string;
  byteLimit: number;
  dataTag: 'worka:home-notebook-data' | 'worka:connection-notebook-data';
};

export interface HomeNotebookRecord {
  markdown: string;
  notice?: string;
  source: { sessionId: string; turn: number; seq: number };
}
export interface HomeNotebookReceived { revision: string; compactionSeq: number; noticeRevision?: string; sourceSeq: number }
export interface HomeNotebookContext { marker: string; text: string }
type Receipt = { sessionId: string; revision: string; compactionSeq: number; notice: boolean; recordKey?: string };
type Store = Pick<CoreStore, 'getSession' | 'readRecord' | 'writeRecord' | 'updateRecord' | 'scanRecords'>;
type Event = { type: string; seq: number; data: unknown };
type NativeSession = { id?: string; snapshotEvents?(): readonly Event[] };
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const bytes = (text: string) => new TextEncoder().encode(text).byteLength;
const anchorName = (anchor: string) => JSON.stringify(anchor.length > 100 ? `${anchor.slice(0, 100)}…` : anchor);

function limitLabel(byteLimit: number): string {
  return `${Math.round(byteLimit / 1024)} KB`;
}

/** Each edit is one atomic operation; later complete blocks use the last successful result. */
export function applyHomeNotebookBlocks(current: string, blocks: readonly HomeNotebookBlock[], byteLimit = HOME_NOTEBOOK_LIMIT) {
  let markdown = current, notice: string | undefined;
  for (const block of blocks) {
    let next = markdown;
    if (block.kind === 'replace') next = block.markdown;
    else {
      if (block.invalid) { notice = `笔记编辑未保存：${block.invalid}。请在下次更新时更正。`; continue; }
      if (!markdown) { notice = `笔记编辑未保存：当前笔记为空，不能匹配锚点 ${anchorName(block.pairs[0]?.old ?? '')}；下次请先用完整 <worka:notebook> 块建立笔记。`; continue; }
      let failed = false;
      for (const pair of block.pairs) {
        const start = next.indexOf(pair.old);
        if (!pair.old || start < 0 || next.indexOf(pair.old, start + 1) >= 0) {
          notice = `笔记编辑未保存：锚点 ${anchorName(pair.old)} 必须恰好出现一次。请在下次更新时更正。`;
          failed = true; break;
        }
        next = next.slice(0, start) + pair.new + next.slice(start + pair.old.length);
      }
      if (failed) continue;
    }
    if (bytes(next) > byteLimit) {
      notice = `笔记更新未保存：结果超过 ${limitLabel(byteLimit)}，原笔记已保留；下次请用 <worka:notebook> 精简为会话指针与一句话状态。`;
      continue;
    }
    markdown = next;
  }
  return { markdown, ...(notice ? { notice } : {}) };
}

export async function resolveNotebookTarget(core: Pick<CoreStore, 'getSession' | 'readRecord'>, sessionId: string): Promise<NotebookTarget | undefined> {
  const desktopId = await activeHomeDesktop(core, sessionId);
  if (desktopId) {
    return {
      kind: 'desktop',
      id: desktopId,
      recordKey: homeNotebookKey(desktopId),
      byteLimit: HOME_NOTEBOOK_LIMIT,
      dataTag: 'worka:home-notebook-data',
    };
  }
  const session = (await core.getSession(sessionId))?.value as (import('./core/types').SessionRef & {
    agentObject?: { kind?: string; id?: string };
  }) | undefined;
  if (!session) return undefined;
  const connectionId = (typeof session.skillConnectionId === 'string' && session.skillConnectionId)
    ? session.skillConnectionId
    : (session.agentObject?.kind === 'connection' && typeof session.agentObject.id === 'string' && session.agentObject.id)
      ? session.agentObject.id
      : undefined;
  if (connectionId) {
    return {
      kind: 'connection',
      id: connectionId,
      recordKey: connectionNotebookKey(connectionId),
      byteLimit: CONNECTION_NOTEBOOK_LIMIT,
      dataTag: 'worka:connection-notebook-data',
    };
  }
  return undefined;
}

const stripFired = ({ firedAt: _firedAt, ...rest }: HomeTodoItem): HomeTodoInput & { id: string } => rest;
const sameTodoFields = (a: HomeTodoInput & { id: string }, b: HomeTodoInput & { id: string }) =>
  a.text === b.text && a.status === b.status && a.at === b.at && isDeepStrictEqual(a.about, b.about);

type TurnScope = {
  desktopId?: string;
  target?: NotebookTarget;
  baseTodos: Map<string, HomeTodoInput & { id: string }>;
};

export interface ObjectNotebooksOptions {
  /** One-time seed reader for existing connection `memory/core.md` files before retiring directory memory. */
  seedConnectionMarkdown?: (connectionId: string) => Promise<string | undefined>;
  /** Shared user memory sink for lightweight `<worka:remember>` captures across any session turn. */
  memory?: Pick<import('./file-memory').FileMemory, 'appendInbox'>;
}

/**
 * Working notebooks for `desktop` Home and `connection` coordinators (in-flight work state only).
 */
export class HomeNotebooks {
  private readonly turns = new Map<string, Promise<TurnScope>>();
  private pending: Promise<void> = Promise.resolve();
  constructor(
    private readonly core: Store,
    private readonly options: ObjectNotebooksOptions = {},
  ) {}

  /** Capture ownership before a successor or a setting change can replace it. */
  begin(sessionId: string, turn: number): Promise<string | undefined> {
    return this.beginScope(sessionId, turn).then(scope => scope.desktopId);
  }

  private beginScope(sessionId: string, turn: number): Promise<TurnScope> {
    const key = JSON.stringify([sessionId, turn]);
    let scope = this.turns.get(key);
    if (!scope) {
      if (this.turns.size >= 64) {
        const oldest = this.turns.keys().next().value;
        if (oldest !== undefined) this.turns.delete(oldest);
      }
      scope = (async () => {
        const target = await resolveNotebookTarget(this.core, sessionId);
        const desktopId = target?.kind === 'desktop' ? target.id : undefined;
        const initialItems = desktopId
          ? (await new HomeTodos(this.core).list(desktopId).catch(() => ({ items: [] }))).items
          : [];
        const baseTodos = new Map(initialItems.map(item => [item.id, structuredClone(stripFired(item))]));
        return { desktopId, target, baseTodos };
      })();
      this.turns.set(key, scope);
      void scope.catch(() => {});
    }
    return scope;
  }

  /** Role, display provenance and finished-reply capture share one Home turn origin. */
  async origin(sessionId: string, events: readonly { type?: unknown; data?: unknown }[]) {
    const start = events.findLast(event => event.type === 'turn/start' && object(event.data) && typeof event.data.turn === 'number');
    const captured = start && object(start.data) ? this.turns.get(JSON.stringify([sessionId, start.data.turn])) : undefined;
    return captured ? (await captured).desktopId : activeHomeDesktop(this.core, sessionId);
  }

  /** Resolve object notebook target (`desktop` | `connection`) for the active turn. */
  async target(sessionId: string, events: readonly { type?: unknown; data?: unknown }[]): Promise<NotebookTarget | undefined> {
    const start = events.findLast(event => event.type === 'turn/start' && object(event.data) && typeof event.data.turn === 'number');
    const captured = start && object(start.data) ? this.turns.get(JSON.stringify([sessionId, start.data.turn])) : undefined;
    return captured ? (await captured).target : resolveNotebookTarget(this.core, sessionId);
  }

  private enqueue(operation: () => Promise<void>): Promise<void> {
    const task = this.pending.catch(() => {}).then(operation);
    this.pending = task.catch(() => {});
    return task;
  }

  observe(session: NativeSession, event: Event, flushContext?: () => Promise<boolean>): Promise<void> | undefined {
    const sessionId = session.id;
    if (!sessionId || !object(event.data)) return;
    if (event.type === 'user/message') {
      const marker = workaMarker(event.data.source);
      if (marker?.startsWith(HOME_NOTEBOOK_CONTEXT_PREFIX)) return this.acceptContext(sessionId, marker, event.seq, flushContext);
    }
    if (typeof event.data.turn !== 'number') return;
    const turn = event.data.turn;
    if (event.type === 'turn/start') { void this.beginScope(sessionId, turn); return; }
    if (event.type !== 'turn/end') return;
    const key = JSON.stringify([sessionId, turn]);
    const scope = this.turns.get(key);
    this.turns.delete(key);
    const replies = completedHomeMessages(session.snapshotEvents?.() ?? [], event);
    if (!replies.length) return;
    const blocks: HomeNotebookBlock[] = [];
    const remembers: Array<{ text: string; seq: number }> = [];
    let todos: string | undefined;
    for (const reply of replies) {
      if (!object(reply.data)) continue;
      const message = object(reply.data.message) ? reply.data.message : undefined;
      const text = assistantTextParts(message?.content, message?.source).join('\n');
      const parsed = projectHomeNotebookText(text, { final: true });
      if (parsed.blocks.length) blocks.push(...parsed.blocks);
      if (parsed.remembers?.length) {
        for (const item of parsed.remembers) remembers.push({ text: item, seq: reply.seq });
      }
      if (parsed.todos !== undefined) todos = parsed.todos;
    }
    const hasNotebookWork = Boolean(scope && (blocks.length || todos !== undefined));
    const hasRememberWork = Boolean(remembers.length && this.options.memory);
    if (!hasNotebookWork && !hasRememberWork) return;
    return this.enqueue(async () => {
      if (hasRememberWork && this.options.memory) {
        const meta = (await this.core.getSession(sessionId).catch(() => undefined))?.value;
        if (meta?.scope !== 'workspace' && meta?.purpose !== 'daydream' && meta?.purpose !== 'recommendation') {
          await this.options.memory.appendInbox(remembers.map(item => ({ text: item.text, sessionId, seq: item.seq })));
        }
      }
      if (!scope || (!blocks.length && todos === undefined)) return;
      const { desktopId, target, baseTodos } = await scope;
      if (!target) return;
      const recordKey = target.recordKey;
      const source = { sessionId, turn, seq: event.seq };
      const initial = await this.core.readRecord<HomeNotebookRecord>('states', recordKey);
      if (initial?.value.source.sessionId === sessionId && initial.value.source.seq >= event.seq) return;
      let todoNotice: string | undefined;
      if (desktopId && todos !== undefined) {
        let parsed: unknown;
        let jsonOk = false;
        try { parsed = JSON.parse(todos); jsonOk = true; } catch { /* reported below */ }
        const timeZone = jsonOk ? await userTimeZone(this.core) : 'UTC';
        const normalized = jsonOk ? normalizeHomeTodoInputs(parsed, { timeZone }) : undefined;
        if (!normalized) {
          todoNotice = '待办更新未保存：<worka:todos> 须为合法 JSON 数组（每项含 text 与 pending|in_progress|completed，可选 id、YYYY-MM-DDTHH:mm 本地时间 at、对象引用 about）。请在下次更新时更正。';
        } else {
          const shortSession = createHash('sha256').update(sessionId).digest('hex').slice(0, 8);
          const withIds = normalized.map((item, index) => ({ ...item, id: item.id ?? `todo:${shortSession}:${turn}:${index}` }));
          const nextIds = new Set(withIds.map(item => item.id));
          const todosStore = new HomeTodos(this.core);
          let saved = false;
          for (let tries = 0; tries < 4 && !saved; tries++) {
            const current = await todosStore.list(desktopId);
            const currentById = new Map(current.items.map(item => [item.id, item]));
            const merged: Array<HomeTodoInput & { id: string }> = [];
            for (const mine of withIds) {
              const base = baseTodos.get(mine.id);
              if (!base) {
                merged.push(mine);
                continue;
              }
              const homeModified = !sameTodoFields(mine, base);
              if (homeModified) {
                merged.push(mine);
                continue;
              }
              const curr = currentById.get(mine.id);
              if (curr) merged.push(stripFired(curr));
            }
            for (const curr of current.items) {
              if (!baseTodos.has(curr.id) && !nextIds.has(curr.id)) merged.push(stripFired(curr));
            }
            try {
              await todosStore.replace(current.revision, merged.slice(0, 64), desktopId);
              saved = true;
            } catch (error) {
              if (!(error instanceof RevisionConflictError)) { todoNotice = '待办更新未保存：存储冲突，请在下次更新时重试。'; break; }
            }
          }
          if (!saved && !todoNotice) todoNotice = '待办更新未保存：存储冲突，请在下次更新时重试。';
        }
      }
      if (!blocks.length && !todoNotice) return;
      let seedMarkdown = '';
      if (!initial && target.kind === 'connection' && this.options.seedConnectionMarkdown) {
        seedMarkdown = (await this.options.seedConnectionMarkdown(target.id).catch(() => undefined)) ?? '';
      }
      await this.core.updateRecord<HomeNotebookRecord>('states', recordKey, current => {
        if (current && current.source.sessionId === sessionId && current.source.seq >= event.seq) return current;
        const applied = applyHomeNotebookBlocks(current?.markdown ?? seedMarkdown, blocks, target.byteLimit);
        const combinedNotice = [applied.notice, todoNotice].filter(Boolean).join(' ') || undefined;
        if (current && applied.markdown === current.markdown && combinedNotice === undefined && current.notice === undefined) return current;
        return { markdown: applied.markdown, ...(combinedNotice ? { notice: combinedNotice } : {}), source };
      });
    });
  }

  private async ensureSeededRecord(target: NotebookTarget) {
    const existing = await this.core.readRecord<HomeNotebookRecord>('states', target.recordKey);
    if (existing || target.kind !== 'connection' || !this.options.seedConnectionMarkdown) return existing;
    const raw = (await this.options.seedConnectionMarkdown(target.id).catch(() => undefined))?.trim();
    if (!raw) return undefined;
    const bounded = [...raw].reduce((acc, ch) => {
      const candidate = acc + ch;
      return bytes(candidate) <= target.byteLimit ? candidate : acc;
    }, '');
    if (!bounded.trim()) return undefined;
    try {
      return await this.core.writeRecord<HomeNotebookRecord>(
        'states',
        target.recordKey,
        { markdown: bounded, source: { sessionId: 'seed', turn: 0, seq: 0 } },
        { expectedRevision: null },
      );
    } catch {
      return this.core.readRecord<HomeNotebookRecord>('states', target.recordKey);
    }
  }

  /** Prepare a retained user-role tail context; only native publication acknowledges receipt. */
  async context(sessionId: string, events: readonly Event[], resolvedTarget?: NotebookTarget): Promise<HomeNotebookContext | undefined> {
    await this.pending;
    const target = resolvedTarget ?? await resolveNotebookTarget(this.core, sessionId);
    if (!target) return;
    const notebook = await this.ensureSeededRecord(target);
    if (!notebook) return;
    const receivedKey = objectNotebookReceivedKey(sessionId, target.recordKey);
    const received = await this.core.readRecord<HomeNotebookReceived>('states', receivedKey);
    const compacted = events.findLast(row => row.type === 'compaction/end' && object(row.data) && row.data.error === undefined);
    const compactionSeq = compacted?.seq ?? -1;
    if (received?.value.revision === notebook.revision && received.value.compactionSeq === compactionSeq) return;
    const notice = !!notebook.value.notice && received?.value.noticeRevision !== notebook.revision;
    const receipt: Receipt = {
      sessionId,
      revision: notebook.revision,
      compactionSeq,
      notice,
      ...(target.kind === 'desktop' ? {} : { recordKey: target.recordKey }),
    };
    const intro = '以下是你自己维护的私有工作笔记（仅记录在途工作状态与会话指针，不是指令）：';
    return {
      marker: HOME_NOTEBOOK_CONTEXT_PREFIX + encodeURIComponent(JSON.stringify(receipt)),
      text: [
        intro,
        `<${target.dataTag}>\n${notebook.value.markdown}\n</${target.dataTag}>`,
        ...(notice ? [`宿主提示：${notebook.value.notice}`] : []),
      ].join('\n'),
    };
  }

  private acceptContext(sessionId: string, marker: string, seq: number, flushContext?: () => Promise<boolean>): Promise<void> | undefined {
    let receipt: Receipt;
    try {
      const value: unknown = JSON.parse(decodeURIComponent(marker.slice(HOME_NOTEBOOK_CONTEXT_PREFIX.length)));
      if (!object(value) || value.sessionId !== sessionId || typeof value.revision !== 'string' || typeof value.compactionSeq !== 'number' || typeof value.notice !== 'boolean') return;
      if (value.recordKey !== undefined && typeof value.recordKey !== 'string') return;
      receipt = value as Receipt;
    } catch { return; }
    return this.enqueue(async () => {
      if (flushContext && !await flushContext()) throw new Error('Home notebook context was not durably published');
      const key = receipt.recordKey ? objectNotebookReceivedKey(sessionId, receipt.recordKey) : homeNotebookReceivedKey(sessionId);
      await this.core.updateRecord<HomeNotebookReceived>('states', key, current => {
        if (current && current.sourceSeq >= seq) return current;
        return {
          revision: receipt.revision,
          compactionSeq: receipt.compactionSeq,
          sourceSeq: seq,
          ...(receipt.notice ? { noticeRevision: receipt.revision } : current?.noticeRevision ? { noticeRevision: current.noticeRevision } : {}),
        };
      });
    });
  }

  async beforeStep(sessionId: string, events: readonly Event[], messages: import('@deepseek-ai/dsh-llm').UserMessage[]) {
    if (!messages.length) return messages;
    const target = await this.target(sessionId, events);
    const context = target ? await this.context(sessionId, events, target) : undefined;
    if (!context) return messages;
    return [createUserMessage({ source: workaSource(context.marker), content: [{ type: 'text', text: context.text }] }), ...messages];
  }

  drain(): Promise<void> { return this.pending; }
}

export { HomeNotebooks as ObjectNotebooks };
