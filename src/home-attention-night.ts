import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { CoreStore } from './core/store';
import { RevisionConflictError } from './core/store-errors';
import type { TranscriptPageOptions } from './history-transcript';
import type { TranscriptMessage } from './harness';
import {
  MEMORY_SESSION_PREFIX,
  type LoggedAttentionEvent,
  type PendingMemoryRange,
  type PendingMemorySession,
} from './home-attention-log';
import { messageSequence } from './memory-transcript';
import type { FileMemory, Fingerprints } from './file-memory';
import { evaluateNightMemoryBudget } from './attention-preferences';
import {
  collectMemoryMessageEvidence,
  linkedTopics,
  parseCompactMemory,
  type CompactBrief,
  type CompactSourceDetail,
  type CompactWrite,
} from './memory-compact';

export const FILE_LIMIT = 48_000;
export const SOURCE_LIMIT = 24_000;
export const TOTAL_LIMIT = 96_000;
export const MEMORY_SESSION_STALE_MS = 7 * 24 * 60 * 60_000;
const MAX_STREAM_PAGES = 600;
export const MAX_SESSION_READS_PER_NIGHT = 32;
const ALWAYS_LOAD_USER_FILES = new Set(['core.md', 'topics/preferences.md']);
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const utf8Bytes = (s: string) => Buffer.byteLength(s, 'utf8');

type Page = { messages: TranscriptMessage[]; messagePage: { nextCursor: number | null } };
export type SimpleMessage = { id: string; role: string; text: string; time?: number };

export type TopicSelectorInput = {
  coreAndPreferences: Record<string, string>;
  availableTopics: string[];
  sourceDigest: string;
};

export type ConsumedSessionCut = {
  snapshotRanges: PendingMemoryRange[];
  /** Number of leading ranges in `snapshotRanges` left completely unconsumed before the reviewed tail. */
  prefixRangesCount: number;
  /** Leading unconsumed ranges older than `MEMORY_SESSION_STALE_MS` retired to prevent permanent starvation. */
  dropLeadingRangesCount?: number;
  /** Remaining unconsumed older prefix of `snapshotRanges[prefixRangesCount]` when batching sliced inside it. */
  remainingRangePrefix?: PendingMemoryRange;
};

export type NightReactionItem = {
  event: string;
  reportedText?: string;
  reaction: { kind: 'dismissed' | 'opened' | 'ignored'; text?: string };
};

export type NightSource = {
  id: string;
  kind: 'inbox' | 'session' | 'reactions';
  summary: string;
  at: number;
  sessionId?: string;
  noteId?: string;
  desktopId?: string;
  messages?: SimpleMessage[];
  inboxLines?: string[];
  reactions?: NightReactionItem[];
  reactionEntries?: Array<{ id: string; version: number }>;
  sessionAck?: { sessionId: string; cut: ConsumedSessionCut };
};

export type NightMemoryPlan = {
  before: Fingerprints;
  files: Record<string, string>;
  sources: NightSource[];
  deadNoteIds: string[];
};

export type NightMemoryResult = {
  processedSourceIds: string[];
  writes: CompactWrite[];
  droppedCount: number;
};

function clipText(text: string, maxPoints: number): string {
  const trimmed = text.trim();
  const points = Array.from(trimmed);
  if (points.length <= maxPoints) return trimmed;
  const head = Math.floor(maxPoints * 0.65);
  const tail = Math.max(80, maxPoints - head - 3);
  return `${points.slice(0, head).join('')} … ${points.slice(-tail).join('')}`;
}

function tryMessageSequence(sessionId: string, messageId: string): number | undefined {
  try {
    return messageSequence(sessionId, messageId);
  } catch {
    return undefined;
  }
}

type TurnSlice = {
  messages: SimpleMessage[];
  startRawIndex: number;
};

function extractEssentialTurnSlices(messages: readonly SimpleMessage[]): TurnSlice[] {
  const slices: TurnSlice[] = [];
  const turnIndices: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    const role = messages[i]!.role;
    if (role === 'user' || role === 'system') turnIndices.push(i);
  }
  if (!turnIndices.length) {
    const lastAssistant = messages.findLast(msg => msg.role === 'assistant');
    if (lastAssistant) {
      return [{ messages: [{ ...lastAssistant, text: clipText(lastAssistant.text, 900) }], startRawIndex: 0 }];
    }
    if (messages.length) {
      return [{ messages: messages.slice(-2).map(m => ({ ...m, text: clipText(m.text, 600) })), startRawIndex: 0 }];
    }
    return [];
  }

  if (turnIndices[0]! > 0) {
    let leadingAssistant: SimpleMessage | undefined;
    for (let i = 0; i < turnIndices[0]!; i++) {
      if (messages[i]!.role === 'assistant') leadingAssistant = messages[i];
    }
    if (leadingAssistant) {
      slices.push({ messages: [{ ...leadingAssistant, text: clipText(leadingAssistant.text, 900) }], startRawIndex: 0 });
    }
  }

  for (let t = 0; t < turnIndices.length; t++) {
    const startIdx = turnIndices[t]!;
    const sliceStart = t === 0 && slices.length === 0 ? 0 : startIdx;
    const endIdx = (t + 1 < turnIndices.length ? turnIndices[t + 1]! : messages.length) - 1;
    const inputMsg = messages[startIdx]!;
    const inputCap = inputMsg.role === 'user' ? 1_200 : 900;
    let finalAssistant: SimpleMessage | undefined;
    for (let j = startIdx + 1; j <= endIdx; j++) {
      if (messages[j]!.role === 'assistant') finalAssistant = messages[j];
    }
    const turnMsgs: SimpleMessage[] = [{ ...inputMsg, text: clipText(inputMsg.text, inputCap) }];
    if (finalAssistant) {
      turnMsgs.push({ ...finalAssistant, text: clipText(finalAssistant.text, 900) });
    }
    slices.push({ messages: turnMsgs, startRawIndex: sliceStart });
  }
  return slices;
}

function packNewestTurnSlices(
  slices: readonly TurnSlice[],
  budgetBytes: number,
  totalRawCount: number,
): { messages: SimpleMessage[]; cutStartRawIndex: number } {
  const chosenReverse: SimpleMessage[][] = [];
  let bytes = 2;
  let cutStartRawIndex = totalRawCount;

  for (let sIdx = slices.length - 1; sIdx >= 0; sIdx--) {
    const slice = slices[sIdx]!;
    const sliceCost = slice.messages.reduce((sum, item) => sum + utf8Bytes(JSON.stringify(item)) + 1, 0);
    if (chosenReverse.length > 0 && bytes + sliceCost > budgetBytes) break;
    if (bytes + sliceCost <= budgetBytes) {
      chosenReverse.push(slice.messages);
      bytes += sliceCost;
      cutStartRawIndex = slice.startRawIndex;
    } else {
      const boundedSlice: SimpleMessage[] = [];
      for (const item of slice.messages) {
        const bounded = { ...item, text: clipText(item.text, 400) };
        const cost = utf8Bytes(JSON.stringify(bounded)) + 1;
        if (boundedSlice.length > 0 && bytes + cost > budgetBytes) break;
        boundedSlice.push(bounded);
        bytes += cost;
      }
      chosenReverse.push(boundedSlice);
      cutStartRawIndex = slice.startRawIndex;
      break;
    }
  }

  return {
    messages: chosenReverse.reverse().flat(),
    cutStartRawIndex: slices.length ? cutStartRawIndex : 0,
  };
}

/** Deterministic compression for oversized (>24 KB) sessions, retaining newest user turns + final assistant replies first. */
export function retainUserAndFinalAssistantMessages(
  messages: readonly SimpleMessage[],
  metaOverhead: Record<string, unknown>,
  sourceId: string,
): SimpleMessage[] {
  const slices = extractEssentialTurnSlices(messages);
  const overhead = utf8Bytes(JSON.stringify({ id: sourceId, ...metaOverhead, messages: [] })) + 32;
  const budget = Math.max(1_500, SOURCE_LIMIT - overhead);
  return packNewestTurnSlices(slices, budget, messages.length).messages;
}

export function parseSelectedTopicPaths(text: string, available: ReadonlySet<string>): string[] {
  const start = text.indexOf('{'), end = text.lastIndexOf('}');
  if (start < 0 || end < start) return [];
  try {
    const parsed = JSON.parse(text.slice(start, end + 1)) as { files?: unknown };
    if (!Array.isArray(parsed.files)) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of parsed.files) {
      if (typeof item !== 'string') continue;
      const cleaned = item.trim().replace(/^\/+/u, '');
      if (!available.has(cleaned) || seen.has(cleaned)) continue;
      seen.add(cleaned);
      out.push(cleaned);
      if (out.length >= 12) break;
    }
    return out;
  } catch {
    return [];
  }
}

type RawIndexedMessage = {
  message: SimpleMessage;
  rangeIndex: number;
};

async function loadPendingSessionMessages(
  pending: PendingMemorySession,
  read: (id: string, options: TranscriptPageOptions) => Promise<Page>,
  signal: AbortSignal,
): Promise<RawIndexedMessage[]> {
  const rawItems: RawIndexedMessage[] = [];
  for (let rIdx = 0; rIdx < pending.ranges.length; rIdx++) {
    const range = pending.ranges[rIdx]!;
    let cursor = range.firstMessageId === undefined ? range.afterSeq + 1 : undefined;
    let pages = 0;
    const ids = new Set<string>();
    do {
      signal.throwIfAborted();
      if (++pages > MAX_STREAM_PAGES) throw Error('source page limit');
      const page = await read(pending.sessionId, {
        ...(range.firstMessageId === undefined ? {} : { fromMessageId: range.firstMessageId }),
        toMessageId: range.lastMessageId,
        limit: 20,
        ...(cursor === undefined ? {} : { cursor }),
      });
      signal.throwIfAborted();
      for (const message of page.messages) {
        if (ids.has(message.id)) throw Error('source repeated a message');
        ids.add(message.id);
        const text = message.id === range.firstMessageId && range.startOffset !== undefined
          ? message.text.slice(range.startOffset)
          : message.text;
        rawItems.push({
          message: {
            id: message.id,
            role: message.role,
            text,
            ...(typeof message.time === 'number' ? { time: message.time } : {}),
          },
          rangeIndex: rIdx,
        });
      }
      const next = page.messagePage.nextCursor;
      if (next !== null && cursor !== undefined && next <= cursor) throw Error('source cursor did not advance');
      cursor = next ?? undefined;
    } while (cursor !== undefined);
    if (!ids.has(range.lastMessageId) || (range.firstMessageId !== undefined && !ids.has(range.firstMessageId))) {
      throw Error('source message range incomplete');
    }
  }
  return rawItems;
}

function buildSessionCut(
  pending: PendingMemorySession,
  rawItems: readonly RawIndexedMessage[],
  cutStartRawIndex: number,
  now: number,
): ConsumedSessionCut {
  const snapshotRanges = pending.ranges.map(r => ({ ...r }));
  if (cutStartRawIndex <= 0 || cutStartRawIndex >= rawItems.length) {
    return { snapshotRanges, prefixRangesCount: 0 };
  }
  const staleBefore = now - MEMORY_SESSION_STALE_MS;
  const isStaleTime = (time: number | undefined): boolean => typeof time === 'number' && time > 0 && time < staleBefore;
  const maxTimeByRange = new Map<number, number>();
  for (let i = 0; i < cutStartRawIndex; i++) {
    const item = rawItems[i]!;
    if (typeof item.message.time === 'number' && item.message.time > 0) {
      const prev = maxTimeByRange.get(item.rangeIndex) ?? 0;
      if (item.message.time > prev) maxTimeByRange.set(item.rangeIndex, item.message.time);
    }
  }
  const firstConsumed = rawItems[cutStartRawIndex]!;
  const lastUnconsumed = rawItems[cutStartRawIndex - 1]!;
  const rIdx = firstConsumed.rangeIndex;
  let dropLeadingRangesCount = 0;
  while (dropLeadingRangesCount < rIdx && isStaleTime(maxTimeByRange.get(dropLeadingRangesCount))) {
    dropLeadingRangesCount++;
  }
  const leading = dropLeadingRangesCount > 0 ? { dropLeadingRangesCount } : {};
  if (lastUnconsumed.rangeIndex < rIdx) {
    return { snapshotRanges, prefixRangesCount: rIdx, ...leading };
  }
  if (isStaleTime(lastUnconsumed.message.time)) {
    return { snapshotRanges, prefixRangesCount: rIdx, ...leading };
  }
  const baseRange = snapshotRanges[rIdx]!;
  const throughSeq = tryMessageSequence(pending.sessionId, lastUnconsumed.message.id);
  if (throughSeq === undefined) {
    return { snapshotRanges, prefixRangesCount: rIdx, ...leading };
  }
  return {
    snapshotRanges,
    prefixRangesCount: rIdx,
    ...leading,
    remainingRangePrefix: {
      ...(baseRange.firstMessageId === undefined ? {} : { firstMessageId: baseRange.firstMessageId }),
      ...(baseRange.startOffset === undefined ? {} : { startOffset: baseRange.startOffset }),
      afterSeq: baseRange.afterSeq,
      lastMessageId: lastUnconsumed.message.id,
      throughSeq,
    },
  };
}

function orderPendingSessions(sessions: readonly PendingMemorySession[]): PendingMemorySession[] {
  if (sessions.length <= 1) return [...sessions];
  const byNewest = [...sessions].sort((a, b) => b.at - a.at || a.sessionId.localeCompare(b.sessionId));
  const oldest = [...sessions].sort((a, b) => a.at - b.at || a.sessionId.localeCompare(b.sessionId))[0]!;
  const ordered: PendingMemorySession[] = [byNewest[0]!];
  if (oldest.sessionId !== byNewest[0]!.sessionId) ordered.push(oldest);
  for (const item of byNewest.slice(1)) {
    if (item.sessionId !== oldest.sessionId) ordered.push(item);
  }
  return ordered;
}

export async function listPendingMemorySessions(core: Pick<CoreStore, 'scanRecords'>): Promise<PendingMemorySession[]> {
  const list: PendingMemorySession[] = [];
  for await (const row of core.scanRecords<PendingMemorySession>('records', { prefix: MEMORY_SESSION_PREFIX })) {
    if (row.value?.sessionId && Array.isArray(row.value.ranges) && row.value.ranges.length > 0) {
      list.push(row.value);
    }
  }
  return list;
}

export async function hasPendingMemorySessions(core: Pick<CoreStore, 'scanRecords'>): Promise<boolean> {
  for await (const row of core.scanRecords<PendingMemorySession>('records', { prefix: MEMORY_SESSION_PREFIX })) {
    if (row.value?.sessionId && Array.isArray(row.value.ranges) && row.value.ranges.length > 0) return true;
  }
  return false;
}

function sameRange(a: PendingMemoryRange, b: PendingMemoryRange): boolean {
  return a.firstMessageId === b.firstMessageId
    && a.startOffset === b.startOffset
    && a.afterSeq === b.afterSeq
    && a.lastMessageId === b.lastMessageId
    && a.throughSeq === b.throughSeq;
}

/** Atomically remove reviewed session ranges while keeping unreviewed older prefixes and concurrent tail arrivals. */
export async function acknowledgePendingMemorySession(
  core: Pick<CoreStore, 'readRecord' | 'commitRecords'>,
  sessionId: string,
  cut: ConsumedSessionCut,
  signal?: AbortSignal,
): Promise<boolean> {
  const key = MEMORY_SESSION_PREFIX + sessionId;
  for (;;) {
    signal?.throwIfAborted();
    const row = await core.readRecord<PendingMemorySession>('records', key);
    signal?.throwIfAborted();
    if (!row) return false;
    const current = row.value;
    const { snapshotRanges, prefixRangesCount, dropLeadingRangesCount = 0, remainingRangePrefix } = cut;
    if (!snapshotRanges.length || current.ranges.length < snapshotRanges.length) return false;
    let prefixMatches = true;
    for (let i = 0; i < snapshotRanges.length - 1; i++) {
      if (!sameRange(current.ranges[i]!, snapshotRanges[i]!)) { prefixMatches = false; break; }
    }
    if (!prefixMatches) return false;
    const curLast = current.ranges[snapshotRanges.length - 1]!;
    const snapLast = snapshotRanges[snapshotRanges.length - 1]!;
    let concurrentTail: PendingMemoryRange | undefined;
    if (!sameRange(curLast, snapLast)) {
      if (curLast.firstMessageId !== snapLast.firstMessageId
        || curLast.afterSeq !== snapLast.afterSeq
        || curLast.startOffset !== snapLast.startOffset
        || curLast.throughSeq <= snapLast.throughSeq) {
        return false;
      }
      concurrentTail = {
        afterSeq: snapLast.throughSeq,
        lastMessageId: curLast.lastMessageId,
        throughSeq: curLast.throughSeq,
      };
    }
    const startIdx = Math.max(0, Math.min(dropLeadingRangesCount, prefixRangesCount));
    const remaining: PendingMemoryRange[] = [
      ...current.ranges.slice(startIdx, prefixRangesCount),
      ...(remainingRangePrefix ? [remainingRangePrefix] : []),
      ...(concurrentTail ? [concurrentTail] : []),
      ...current.ranges.slice(snapshotRanges.length),
    ];
    try {
      await core.commitRecords([{
        table: 'records', key, expectedRevision: row.revision,
        ...(remaining.length ? { value: { ...current, ranges: remaining } } : { delete: true }),
      }], { verify: () => signal?.throwIfAborted() });
      return true;
    } catch (error) {
      if (!(error instanceof RevisionConflictError)) throw error;
    }
  }
}

/**
 * Prepare tonight's bounded memory baseline (`<= 48 KB` UTF-8) and high-signal sources (`inbox.md` + human sessions).
 */
export async function prepareNightMemory(
  memory: FileMemory,
  pendingSessions: readonly PendingMemorySession[],
  read: (id: string, options: TranscriptPageOptions) => Promise<Page>,
  signal: AbortSignal,
  options: {
    inboxLines?: readonly string[];
    selectTopics?: (input: TopicSelectorInput) => Promise<readonly string[]>;
    noteExists?: (noteId: string) => Promise<boolean>;
    maxSessionReads?: number;
    reactionEntries?: readonly LoggedAttentionEvent[];
    now?: number;
  } = {},
): Promise<NightMemoryPlan | undefined> {
  const inboxLines = options.inboxLines ?? await memory.readInboxLines();
  const reactionEntries = options.reactionEntries ?? [];
  if (!inboxLines.length && !pendingSessions.length && !reactionEntries.length) return undefined;
  signal.throwIfAborted();

  const before = await memory.fingerprints();
  const soulRaw = await readFile(resolve(memory.root, 'soul.md'), 'utf8').catch(() => undefined);
  if (soulRaw !== undefined && soulRaw.split(/\r?\n/u).some(line => { const t = line.trim(); return Boolean(t) && !/^#{1,6}\s/u.test(t); })) {
    before['soul.md'] = hash(soulRaw);
  }
  const verifiedDiskTexts = new Map<string, string>();
  const requiredNames: string[] = [];
  const optionalNames: string[] = [];
  for (const name of Object.keys(before).sort((a, b) => a.localeCompare(b))) {
    signal.throwIfAborted();
    const text = name === 'soul.md' && soulRaw !== undefined ? soulRaw : await readFile(resolve(memory.root, name), 'utf8');
    if (hash(text) !== before[name]) throw Error(`memory changed while preparing: ${name}`);
    verifiedDiskTexts.set(name, text);
    if (ALWAYS_LOAD_USER_FILES.has(name) || name === 'soul.md') requiredNames.push(name);
    else optionalNames.push(name);
  }

  const files: Record<string, string> = {};
  let fileBytes = 0;
  for (const name of requiredNames) {
    const text = verifiedDiskTexts.get(name)!;
    const len = utf8Bytes(text);
    if (fileBytes + len > FILE_LIMIT || fileBytes + len > TOTAL_LIMIT) {
      throw Error('required memory files exceed compact budget');
    }
    fileBytes += len;
    files[name] = text;
  }

  // Deterministically detect any `/notes/<uuid>` links pointing to deleted notes across memory files.
  const deadNoteIds = new Set<string>();
  const topicsWithDeadNotes = new Set<string>();
  if (options.noteExists) {
    const noteRefsByFile = new Map<string, Set<string>>();
    const allNoteIds = new Set<string>();
    for (const [name, text] of verifiedDiskTexts) {
      const refs = new Set<string>();
      for (const m of text.matchAll(/\/notes\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/giu)) {
        const nid = m[1]!;
        refs.add(nid);
        allNoteIds.add(nid);
      }
      if (refs.size) noteRefsByFile.set(name, refs);
    }
    for (const nid of allNoteIds) {
      signal.throwIfAborted();
      if (!(await options.noteExists(nid).catch(() => true))) deadNoteIds.add(nid);
    }
    if (deadNoteIds.size) {
      for (const [name, refs] of noteRefsByFile) {
        if (name.startsWith('topics/') && name !== 'topics/preferences.md' && [...refs].some(id => deadNoteIds.has(id))) {
          topicsWithDeadNotes.add(name);
        }
      }
    }
  }

  const stagedSources: NightSource[] = [];
  let stagedSourceBytes = 0;
  const maxSourceBudget = Math.max(SOURCE_LIMIT, TOTAL_LIMIT - FILE_LIMIT);
  let nextId = 0;

  if (inboxLines.length > 0) {
    const cid = String(nextId + 1);
    const stagedInboxLines: string[] = [];
    for (const line of inboxLines) {
      const candidateLines = [...stagedInboxLines, line];
      const summary = `Captured memory inbox (${candidateLines.length}):\n${candidateLines.join('\n')}`;
      const cost = utf8Bytes(JSON.stringify({ id: cid, kind: 'inbox', summary }));
      if (stagedInboxLines.length > 0 && cost > SOURCE_LIMIT) break;
      stagedInboxLines.push(line);
    }
    if (stagedInboxLines.length > 0) {
      const summary = `Captured memory inbox (${stagedInboxLines.length}):\n${stagedInboxLines.join('\n')}`;
      const cost = utf8Bytes(JSON.stringify({ id: cid, kind: 'inbox', summary }));
      if (cost <= SOURCE_LIMIT && fileBytes + cost <= TOTAL_LIMIT) {
        nextId++;
        stagedSourceBytes += cost;
        stagedSources.push({
          id: cid,
          kind: 'inbox',
          summary,
          at: Date.now(),
          inboxLines: stagedInboxLines,
        });
      }
    }
  }

  if (reactionEntries.length > 0) {
    const cid = String(nextId + 1);
    const items: NightReactionItem[] = reactionEntries.map(entry => ({
      event: entry.event.line.slice(0, 200),
      ...(entry.decision?.reportedText ? { reportedText: entry.decision.reportedText.slice(0, 240) } : {}),
      reaction: {
        kind: entry.decision!.reaction!.kind,
        ...(entry.decision!.reaction!.text ? { text: entry.decision!.reaction!.text.slice(0, 120) } : {}),
      },
    }));
    const summary = `User attention feedback (${items.length})`;
    const cost = utf8Bytes(JSON.stringify({ id: cid, kind: 'reactions', summary, reactions: items }));
    if (cost <= SOURCE_LIMIT && fileBytes + cost <= TOTAL_LIMIT) {
      nextId++;
      stagedSourceBytes += cost;
      stagedSources.push({
        id: cid,
        kind: 'reactions',
        summary,
        at: Date.now(),
        reactions: items,
        reactionEntries: reactionEntries.map(({ id, version }) => ({ id, version })),
      });
    }
  }

  const maxReads = options.maxSessionReads ?? MAX_SESSION_READS_PER_NIGHT;
  let readsUsed = 0;
  for (const pending of orderPendingSessions(pendingSessions)) {
    signal.throwIfAborted();
    if (readsUsed >= maxReads) break;
    const cid = String(nextId + 1);
    const minCost = utf8Bytes(JSON.stringify({ id: cid, kind: 'session', sessionId: pending.sessionId }));
    if (fileBytes + stagedSourceBytes + minCost > TOTAL_LIMIT) continue;
    if (optionalNames.length > 0 && stagedSources.length > 0 && stagedSourceBytes + minCost > maxSourceBudget) continue;

    readsUsed++;
    let rawItems: RawIndexedMessage[];
    try {
      rawItems = await loadPendingSessionMessages(pending, read, signal);
    } catch {
      signal.throwIfAborted();
      continue;
    }

    const rawMessages = rawItems.map(r => r.message);
    const summary = `Session ${pending.sessionId}`;
    const envelope = { id: cid, kind: 'session', sessionId: pending.sessionId, summary };
    const remainingTotal = TOTAL_LIMIT - fileBytes - stagedSourceBytes;
    const remainingSourceCap = optionalNames.length > 0 && stagedSources.length > 0
      ? Math.min(SOURCE_LIMIT, maxSourceBudget - stagedSourceBytes, remainingTotal)
      : Math.min(SOURCE_LIMIT, remainingTotal);
    if (remainingSourceCap < 2_000) continue;
    let messages = rawMessages;
    let cutStartRawIndex = 0;
    if (utf8Bytes(JSON.stringify({ ...envelope, messages })) > remainingSourceCap) {
      const slices = extractEssentialTurnSlices(rawMessages);
      const overhead = utf8Bytes(JSON.stringify({ ...envelope, messages: [] })) + 32;
      const fitted = packNewestTurnSlices(slices, Math.max(1_500, remainingSourceCap - overhead), rawItems.length);
      messages = fitted.messages;
      cutStartRawIndex = fitted.cutStartRawIndex;
    }
    const cost = utf8Bytes(JSON.stringify({ ...envelope, messages }));
    if (cost > remainingSourceCap || fileBytes + stagedSourceBytes + cost > TOTAL_LIMIT) continue;

    nextId++;
    stagedSourceBytes += cost;
    stagedSources.push({
      id: cid,
      kind: 'session',
      summary,
      at: pending.at,
      sessionId: pending.sessionId,
      ...(pending.noteId ? { noteId: pending.noteId } : {}),
      ...(pending.desktopId ? { desktopId: pending.desktopId } : {}),
      messages,
      sessionAck: {
        sessionId: pending.sessionId,
        cut: buildSessionCut(pending, rawItems, cutStartRawIndex, options.now ?? Date.now()),
      },
    });
  }

  if (!stagedSources.length) return undefined;

  const totalOptionalBytes = optionalNames.reduce((sum, name) => sum + utf8Bytes(verifiedDiskTexts.get(name)!), 0);
  const fitsAllTopics = fileBytes + totalOptionalBytes <= FILE_LIMIT && fileBytes + totalOptionalBytes + stagedSourceBytes <= TOTAL_LIMIT;
  let chosenOptionalNames = optionalNames;
  if (!fitsAllTopics && optionalNames.length > 0) {
    if (options.selectTopics) {
      const messageSourceCount = Math.max(1, stagedSources.filter(s => s.messages?.length).length);
      const perSessionCap = Math.max(240, Math.min(1_200, Math.floor(3_200 / messageSourceCount)));
      const digest = stagedSources
        .map(s => {
          if (s.inboxLines?.length) {
            const perLineCap = Math.max(80, Math.min(240, Math.floor(2_400 / s.inboxLines.length)));
            return s.inboxLines.map(line => clipText(line, perLineCap)).join('\n');
          }
          const relevant = s.messages?.filter(m => m.role === 'user' || m.role === 'assistant' || m.role === 'system') ?? [];
          if (!relevant.length) return clipText(s.summary, 180);
          const perMsgCap = Math.max(60, Math.min(200, Math.floor(perSessionCap / relevant.length)));
          const snippet = relevant.map(m => clipText(m.text, perMsgCap)).join(' | ');
          return `${clipText(s.summary, 100)} (${snippet})`;
        })
        .join('\n');
      let selectorFailed = false;
      try {
        const picked = await options.selectTopics({
          coreAndPreferences: { ...files },
          availableTopics: optionalNames,
          sourceDigest: clipText(digest, 4_000),
        });
        const availableSet = new Set(optionalNames);
        chosenOptionalNames = picked.filter(name => availableSet.has(name));
      } catch (err) {
        signal.throwIfAborted();
        const msg = err instanceof Error ? err.message : String(err);
        if (/insufficient balance|额度已用完|quota exceeded/iu.test(msg)) throw err;
        selectorFailed = true;
        chosenOptionalNames = [];
      }
      if (!selectorFailed) {
        const coreLinks = linkedTopics(files['core.md'] ?? '');
        const isNonCanonicalTopicPath = (name: string): boolean => {
          const parts = name.split('/');
          if (parts.length > 2) return true;
          const base = parts.at(-1) ?? '';
          return /%[0-9a-f]{2}/iu.test(name) || /^[0-9a-f]{32,}\.md$/iu.test(base);
        };
        const structuralHygiene = optionalNames.filter(name => {
          if (isNonCanonicalTopicPath(name)) return true;
          if (!coreLinks.has(name)) return utf8Bytes(verifiedDiskTexts.get(name) ?? '') <= 12_000;
          return false;
        });
        const structuralBasenames = structuralHygiene.map(name => name.split('/').at(-1) ?? '').filter(Boolean);
        const referrers = structuralBasenames.length
          ? optionalNames.filter(name => !structuralHygiene.includes(name) && structuralBasenames.some(base => (verifiedDiskTexts.get(name) ?? '').includes(base)))
          : [];
        const oversizedLinked = optionalNames.filter(name =>
          coreLinks.has(name) && utf8Bytes(verifiedDiskTexts.get(name) ?? '') > 8_192,
        );
        const chosenSet = new Set(chosenOptionalNames);
        for (const extra of [...topicsWithDeadNotes, ...structuralHygiene, ...referrers, ...oversizedLinked]) {
          if (!chosenSet.has(extra)) {
            chosenSet.add(extra);
            chosenOptionalNames.push(extra);
          }
        }
      }
    } else {
      chosenOptionalNames = [];
    }
  }

  for (const name of chosenOptionalNames) {
    const text = verifiedDiskTexts.get(name)!;
    const len = utf8Bytes(text);
    if (fileBytes + len <= FILE_LIMIT && fileBytes + len + stagedSourceBytes <= TOTAL_LIMIT) {
      fileBytes += len;
      files[name] = text;
    }
  }

  return {
    before,
    files,
    sources: stagedSources,
    deadNoteIds: [...deadNoteIds].sort(),
  };
}

function buildCompactSourceDetail(source: NightSource): CompactSourceDetail {
  if (source.kind === 'inbox' || source.kind === 'reactions') {
    return {
      id: source.id,
      file: source.id,
      sessionId: source.kind === 'inbox' ? 'memory:inbox' : 'memory:reactions',
      hasHumanMessage: false,
    };
  }
  const evidence = source.messages ? collectMemoryMessageEvidence(source.messages) : { humanMessages: new Map(), allMessageIds: new Set<string>() };
  return {
    id: source.id,
    file: source.id,
    sessionId: source.sessionId,
    hasHumanMessage: evidence.humanMessages.size > 0,
    ...evidence,
  };
}

/** Validate nightly consolidation output (`{processed, writes}` or legacy `{spaces:[...]}`). */
export function parseNightMemoryOutput(text: string, plan: NightMemoryPlan): NightMemoryResult | undefined {
  const start = text.indexOf('{'), end = text.lastIndexOf('}');
  if (start < 0 || end < start) return;
  try {
    const output = JSON.parse(text.slice(start, end + 1)) as Record<string, unknown>;
    let target: Record<string, unknown> = output;
    if (Array.isArray(output.spaces)) {
      if (output.spaces.length !== 1 || !output.spaces[0] || typeof output.spaces[0] !== 'object') return;
      const sp = output.spaces[0] as Record<string, unknown>;
      if (sp.id !== undefined && sp.id !== 'user') return;
      target = sp;
    }
    const needsCompaction = evaluateNightMemoryBudget(plan.files).needsCompaction;
    const brief: CompactBrief = {
      files: plan.files,
      existing: plan.before,
      needsCompaction,
      sources: plan.sources.map(buildCompactSourceDetail),
    };
    const parsed = parseCompactMemory(JSON.stringify({ processed: target.processed, writes: target.writes }), brief);
    if (!parsed) return;
    return {
      processedSourceIds: parsed.processed,
      writes: parsed.writes,
      droppedCount: parsed.droppedCount,
    };
  } catch {
    return;
  }
}
