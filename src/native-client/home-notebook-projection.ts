import type { Context } from '@deepseek-ai/cordis';
import type { SessionId } from '@deepseek-ai/dsh-session/types';
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client';
import type { ConversationDisplayProjection, ConversationLocationData, ConversationViewNode } from '@deepseek-ai/dsh-client-ui-conversation/client';
import { assistantTextParts, projectHomeFinal, supersededCommentaryIndices, type HomeFinalMessages } from '../home-notebook-final';
import { attentionMessageText } from '../home-attention-message';
import { transcriptText } from '../memory-transcript';
import { hasHomeAnswerStart, homeAnswerStartOffset, projectHomeNotebookText } from '../home-notebook-text';
import { workaMarker } from '../message-source';
import { homeMarkdownFormatter } from '../home-markdown-links';
import { homeAnswerBlocks, isHomeFinalAnswer, isHomeFinalCut, isHumanTurnInput, isSupersededTurnMessage, turnCommentaryIndices } from './home-presentation';
import { nativeMessagePresentation } from './message-presentation';
import { nativeCopy } from './messages';

const HOME_HIDDEN_NODE_KINDS = new Set([
  'tool-call',
  'turn-process',
  'model-retry',
  'compaction',
  'manual-compaction',
  'system-prompt',
  'relay-codex-process',
  'relay-codex-activity',
  'relay-claude-activity',
]);
const hideNode = (node: ConversationViewNode): ConversationViewNode =>
  (node as { visibility?: string }).visibility === 'hidden' ? node : { ...node, visibility: 'hidden' } as ConversationViewNode;

type ObjectValue = Record<string, unknown>;
type Face = { getSnapshot(): unknown; subscribe(listener: () => void): () => void };
const EMPTY_FINAL: HomeFinalMessages = { turns: {} };
type EventEntry = { type?: string; event: { type: string; seq?: number; data?: unknown } };
type EventWindowSnapshot = {
  entries: readonly EventEntry[];
  revision?: number;
  change?: {
    kind: string;
    entries?: readonly EventEntry[];
    entry?: EventEntry;
  };
};
type Binding = {
  session: {
    getSnapshot?(): { openState?: string };
    projections: { faceOf(key: string): Face };
  };
  eventSource?: {
    getSnapshot(): EventWindowSnapshot;
    subscribe(listener: () => void): () => void;
  };
  ctx?: Pick<Context, 'effect'>;
};
const object = (value: unknown): value is ObjectValue => !!value && typeof value === 'object' && !Array.isArray(value);
const notebookContext = (source: unknown) => workaMarker(source)?.startsWith('workbench/context/home-notebook/') === true;

type TextFormatter = ((text: string) => string) & { blocks?: (text: readonly string[]) => string[]; key?: () => string };
type BlockCache = { text: string; reasoning: string; formatKey?: string; value: unknown };

/** Filter accumulated text, then format with the whole Markdown fence context. */
function projectBlocks(blocks: unknown, project: (text: string, last: boolean, kind: 'text' | 'reasoning') => string, format: TextFormatter,
  cache?: WeakMap<object, BlockCache>): unknown {
  if (!Array.isArray(blocks)) return blocks;
  const indices = { text: [] as number[], reasoning: [] as number[] };
  const raw = { text: '', reasoning: '' };
  blocks.forEach((block, index) => {
    if (object(block) && (block.kind === 'text' || block.kind === 'reasoning') && typeof block.text === 'string') {
      indices[block.kind].push(index);
      raw[block.kind] += block.text;
    }
  });
  const visible = {
    text: indices.text.length ? project(raw.text, true, 'text') : '',
    reasoning: indices.reasoning.length ? project(raw.reasoning, true, 'reasoning') : '',
  };
  const saved = cache?.get(blocks), formatKey = format.key?.();
  if (saved?.text === visible.text && saved.reasoning === visible.reasoning && saved.formatKey === formatKey) return saved.value;
  const chunks = new Array<{ kind: 'text' | 'reasoning'; text: string } | undefined>(blocks.length);
  for (const kind of ['text', 'reasoning'] as const) {
    const list = indices[kind], full = visible[kind];
    let prior = '', end = 0;
    list.forEach((at, pos) => {
      if (!full) { chunks[at] = { kind, text: '' }; return; }
      if (pos === list.length - 1) { chunks[at] = { kind, text: full.slice(end) }; return; }
      prior += (blocks[at] as { text: string }).text;
      const prefix = project(prior, false, kind);
      const nextEnd = full.startsWith(prefix) ? Math.max(end, prefix.length) : end;
      chunks[at] = { kind, text: full.slice(end, nextEnd) };
      end = nextEnd;
    });
  }
  const formatted = { text: [] as string[], reasoning: [] as string[] };
  for (const kind of ['text', 'reasoning'] as const) {
    const own = indices[kind].map(at => chunks[at]!.text);
    formatted[kind] = format.blocks ? format.blocks(own) : own.map(format);
  }
  const index = { text: 0, reasoning: 0 };
  let changed = false;
  const next = blocks.map((block, at) => {
    const chunk = chunks[at];
    if (!chunk) return block;
    const text = formatted[chunk.kind][index[chunk.kind]++]!;
    if (text === block.text) return block;
    changed = true;
    return { ...block, text };
  });
  const value = changed ? next : blocks;
  cache?.set(blocks, { ...visible, formatKey, value });
  return value;
}

function presentWorkbenchActivity(activity: unknown): unknown {
  if (!object(activity) || activity.type !== 'dynamicToolCall' || activity.title !== 'dsh / workbench') return activity;
  const title = nativeCopy().workbenchActivity;
  if (typeof activity.output === 'string' && /^\s*\{\s*"ok"\s*:\s*false\b/.test(activity.output)) {
    try {
      const result: unknown = JSON.parse(activity.output);
      if (object(result) && result.ok === false && typeof result.error === 'string' && result.error.trim()) {
        return { ...activity, title: `${title} · ${result.error.trim()}`, status: 'error' };
      }
    } catch { /* Relay may publish an incomplete output while a call runs. */ }
  }
  return { ...activity, title };
}

function separateConcatenatedReasoningHeadings(text: string): string {
  return text.includes('****')
    ? text.replace(/\*\*([^*\r\n]+)\*\*(?=\*\*[^*\r\n]+\*\*)/g, '**$1**\n\n')
    : text;
}

function normalizeCodexProcessState(value: unknown, presentActivities = false): unknown {
  if (!object(value) || !Array.isArray(value.segments)) return value;
  let lastFinal = -1;
  value.segments.forEach((seg, idx) => {
    if (object(seg) && seg.kind === 'text' && seg.phase === 'final_answer' && typeof seg.text === 'string' && seg.text.trim()) {
      lastFinal = idx;
    }
  });
  let changed = false;
  const segments = value.segments.map((seg, idx) => {
    if (!object(seg)) return seg;
    if (presentActivities && seg.kind === 'activity') {
      const activity = presentWorkbenchActivity(seg.activity);
      if (activity === seg.activity) return seg;
      changed = true;
      return { ...seg, activity };
    }
    if (seg.kind === 'reasoning' && typeof seg.text === 'string') {
      const text = separateConcatenatedReasoningHeadings(seg.text);
      if (text !== seg.text) {
        changed = true;
        return { ...seg, text };
      }
    }
    if (lastFinal >= 0 && idx !== lastFinal && seg.kind === 'text' && seg.phase === 'final_answer') {
      changed = true;
      return { ...seg, phase: 'commentary' };
    }
    return seg;
  });
  return changed ? { ...value, segments } : value;
}

/** One client-owned display boundary shared by native rows, copy data and Relay. */
export class HomeNotebookDisplayProjection {
  private readonly watched = new Map<string, {
    binding: Binding;
    face: Face;
    refreshRequested: boolean;
    fallbackRevision: number | undefined;
    fallbackEntries: readonly EventEntry[] | undefined;
    fallbackEmpty: boolean;
    fallbackValue: HomeFinalMessages | undefined;
    stop: () => void;
  }>();
  private readonly listeners = new Set<() => void>();
  private unregister: (() => void) | undefined;
  private readonly finishedBlocks = new WeakMap<object, BlockCache>();
  private readonly stopHome: () => void;
  constructor(private readonly binding: (sessionId: string) => Binding | undefined,
    private readonly isHome: (sessionId: string) => boolean, subscribeHome: (listener: () => void) => () => void,
    private readonly formatText: TextFormatter = text => text,
    private readonly finalAnswersOnly = false,
    private readonly refreshProjections?: (sessionId: string) => void) { this.stopHome = subscribeHome(this.changed); }

  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  private changed = () => { for (const listener of this.listeners) listener(); };

  private syncFallback(watched: NonNullable<ReturnType<HomeNotebookDisplayProjection['watched']['get']>>): boolean {
    const snap = watched.binding.eventSource?.getSnapshot();
    if (!snap) {
      const had = watched.fallbackValue !== undefined;
      watched.fallbackRevision = undefined;
      watched.fallbackEntries = undefined;
      watched.fallbackEmpty = true;
      watched.fallbackValue = undefined;
      return had;
    }
    if (snap.revision !== undefined && snap.revision === watched.fallbackRevision) return false;
    if (watched.fallbackRevision !== undefined && snap.revision === watched.fallbackRevision + 1 && snap.change) {
      if (snap.change.kind === 'append' && Array.isArray(snap.change.entries)) {
        watched.fallbackRevision = snap.revision;
        const base = watched.fallbackValue ?? EMPTY_FINAL;
        let next = base;
        let sawDurable = false;
        for (const item of snap.change.entries) {
          if (item.type === 'transient') continue;
          sawDurable = true;
          next = projectHomeFinal(next, { type: item.event.type, seq: item.event.seq, data: item.event.data });
        }
        if (sawDurable) watched.fallbackEmpty = false;
        const nextValue = watched.fallbackEmpty && next === EMPTY_FINAL ? undefined : next;
        const changed = nextValue !== watched.fallbackValue;
        watched.fallbackValue = nextValue;
        return changed;
      }
      if (snap.change.kind === 'settle-assistant' && !snap.change.entry) {
        watched.fallbackRevision = snap.revision;
        return false;
      }
    }
    const entries = snap.entries;
    if (snap.revision === undefined && watched.fallbackEntries === entries) return false;
    watched.fallbackRevision = snap.revision;
    watched.fallbackEntries = snap.revision === undefined ? entries : undefined;
    if (!entries.length) {
      const had = watched.fallbackValue !== undefined;
      watched.fallbackEmpty = true;
      watched.fallbackValue = undefined;
      return had;
    }
    let folded: HomeFinalMessages = EMPTY_FINAL;
    for (const item of entries) {
      if (item.type === 'transient') continue;
      folded = projectHomeFinal(folded, { type: item.event.type, seq: item.event.seq, data: item.event.data });
    }
    watched.fallbackEmpty = false;
    const changed = watched.fallbackValue !== folded;
    watched.fallbackValue = folded;
    return changed;
  }

  private metadata(sessionId: string | undefined): HomeFinalMessages | undefined {
    if (!sessionId) return;
    const binding = this.binding(sessionId);
    const previous = this.watched.get(sessionId);
    if (!binding) { previous?.stop(); this.watched.delete(sessionId); return; }
    let watched = previous;
    if (watched?.binding !== binding) {
      watched?.stop();
      const face = binding.session.projections.faceOf('workaHomeFinal');
      const stopFace = face.subscribe(this.changed);
      let stopped = false, stopScope: (() => unknown) | undefined;
      const nextWatched = {
        binding,
        face,
        refreshRequested: false,
        fallbackRevision: undefined as number | undefined,
        fallbackEntries: undefined as readonly EventEntry[] | undefined,
        fallbackEmpty: true,
        fallbackValue: undefined as HomeFinalMessages | undefined,
        stop() {
          if (stopped) return;
          stopped = true; stopFace(); stopEvents?.(); void stopScope?.();
        },
      };
      const stopEvents = binding.eventSource?.subscribe(() => {
        if (face.getSnapshot() !== undefined) return;
        if (this.syncFallback(nextWatched)) this.changed();
      });
      watched = nextWatched;
      this.watched.set(sessionId, watched);
      const current = watched;
      stopScope = binding.ctx?.effect(() => () => {
        if (stopped) return;
        stopped = true; stopFace(); stopEvents?.();
        if (this.watched.get(sessionId) === current) this.watched.delete(sessionId);
      }, 'Home notebook display scope');
    }
    const authoritative = watched.face.getSnapshot() as HomeFinalMessages | undefined;
    if (authoritative !== undefined) {
      watched.refreshRequested = false;
      watched.fallbackRevision = undefined;
      watched.fallbackEntries = undefined;
      watched.fallbackEmpty = true;
      watched.fallbackValue = undefined;
      return authoritative;
    }
    if (this.isHome(sessionId) && !watched.refreshRequested && binding.session.getSnapshot?.().openState === 'open') {
      watched.refreshRequested = true;
      this.refreshProjections?.(sessionId);
    }
    this.syncFallback(watched);
    return watched.fallbackValue;
  }

  /** Reuse the native final-identity projection when confirming an actually readable Home reply. */
  isCompletedAnswer = (sessionId: string, turn: number, seq: number): boolean =>
    isHomeFinalAnswer(this.metadata(sessionId)?.turns?.[String(turn)], seq);

  hasVisibleEntries = (sessionId: string, entries: readonly { event: { type: string; seq?: number; data?: unknown } }[]): boolean => {
    if (!this.isHome(sessionId)) return entries.length > 0;
    return entries.some(({ event }) => {
      if (!object(event.data)) return false;
      if (event.type === 'user/message') {
        const source = event.data.source;
        if (!object(source) || notebookContext(source) || !Array.isArray(event.data.content)) return false;
        const notice = attentionMessageText(source, event.data.content);
        if (notice !== undefined) return notice.trim().length > 0;
        if (source.kind === 'user' || source.kind === 'user-question-reply') {
          return transcriptText(event.data.content).trim().length > 0;
        }
        return false;
      }
      if (event.type === 'assistant/message') {
        if (event.data.interrupted === true || !object(event.data.message)) return false;
        const turn = typeof event.data.turn === 'number' ? event.data.turn : 0;
        const parts = assistantTextParts(event.data.message.content, event.data.message.source);
        return this.projectAssistantText(sessionId, turn, parts.join(''), typeof event.seq === 'number' ? { seq: event.seq } : undefined).trim().length > 0;
      }
      return false;
    });
  };

  /** An explicit answer start reveals prose; completion still owns the durable reply identity. */
  private canRevealAnswer(sessionId: string, turn: number, seq: number | undefined, answerStarted: boolean, interrupted = false): boolean {
    if (interrupted) return false;
    const state = this.metadata(sessionId)?.turns?.[String(turn)];
    if (isHomeFinalAnswer(state, seq)) return true;
    if (state?.finalSeq !== undefined || state?.turnClosed === true || isSupersededTurnMessage(state, seq)) return false;
    return answerStarted;
  }

  projectAssistantText = (sessionId: string | undefined, turn: number, text: string, position?: { step?: number; seq?: number }): string => {
    if (sessionId && this.isHome(sessionId) && this.finalAnswersOnly &&
      !this.canRevealAnswer(sessionId, turn, position?.seq, hasHomeAnswerStart(text))) return '';
    return this.formatText(sessionId ? this.privateText(sessionId, turn, text, position) : text);
  };

  private privateText = (sessionId: string | undefined, turn: number, text: string, position?: { step?: number; seq?: number }, last = true, answerOnly = false): string => {
    if (!sessionId) return text;
    const state = this.metadata(sessionId)?.turns?.[String(turn)];
    const seq = position?.seq;
    // A later assistant message in the same exchange proves this one preceded a
    // tool/step and is ordinary text. An unknown live message uses the safe cut.
    if (isSupersededTurnMessage(state, seq)) return text;
    return projectHomeNotebookText(text, { final: last && isHomeFinalCut(state, seq), answerOnly }).text;
  };

  locationData = (data: ConversationLocationData, context: {
    sessionId?: string;
    matches?: readonly { event?: { type?: string; data?: unknown } }[];
  }): ConversationLocationData => {
    const rawData = data as { kind?: string; key?: string; value?: unknown };
    if (rawData.kind === 'turn' && rawData.key === 'relay-codex-process') {
      const normalized = normalizeCodexProcessState(rawData.value, !context.sessionId || !this.isHome(context.sessionId));
      return normalized === rawData.value ? data : { ...rawData, value: normalized } as unknown as ConversationLocationData;
    }
    if (context.sessionId && this.isHome(context.sessionId) && rawData.kind === 'turn' && rawData.key === 'deliverables' && object(rawData.value)) {
      return 'changes' in rawData.value ? { ...rawData, value: { ...rawData.value, changes: undefined } } as unknown as ConversationLocationData : data;
    }
    if (data.kind !== 'step' || data.key !== 'assistant-step' || !object(data.value)) return data;
    if (!context.sessionId) return data;
    const final = data.value.finalNode;
    const position = { step: data.step,
      ...(object(final) && typeof final.seq === 'number' && Number.isSafeInteger(final.seq) ? { seq: final.seq } : {}),
    };
    const answersOnly = this.finalAnswersOnly && this.isHome(context.sessionId);
    const turnState = this.metadata(context.sessionId)?.turns?.[String(data.turn)];
    const finalCut = isHomeFinalCut(turnState, position.seq);
    const interrupted = data.value.status === 'interrupted' || (object(final) && final.interrupted === true);
    const settledEvent = context.matches?.findLast(m => m.event?.type === 'assistant/message')?.event;
    const settledMsg = object(settledEvent?.data) && object(settledEvent.data.message) ? settledEvent.data.message : undefined;
    const fallbackCommentary = turnCommentaryIndices(turnState, position.seq);
    const demoteCommentary = (rawBlocks: unknown): unknown => {
      if (!Array.isArray(rawBlocks)) return rawBlocks;
      let commentary = supersededCommentaryIndices(rawBlocks, settledMsg?.content, settledMsg?.source, fallbackCommentary);
      // A native message part may start or restart the answer even when the
      // previous part has no newline. Keep adjacent marker fragments and
      // Markdown fence context intact when locating the latest boundary.
      const textIndices = rawBlocks.flatMap((b, idx) =>
        !commentary?.has(idx) && object(b) && b.kind === 'text' && typeof b.text === 'string' ? [idx] : []);
      if (textIndices.length > 1) {
        const parts = textIndices.map(idx => (rawBlocks[idx] as { text: string }).text);
        const text = parts.join('');
        let offset = parts[0]!.length, answerBlock = -1, withholdTail = false;
        for (let index = 1; index < parts.length; index++) {
          const tail = text.slice(offset);
          const trimmed = tail.startsWith('\r\n') ? tail.slice(2) : tail.startsWith('\n') ? tail.slice(1) : tail;
          const lead = tail.length - trimmed.length;
          if (trimmed.startsWith('<worka:answer>')
            && (answerBlock < 0 || finalCut || /^<worka:answer>[ \t]*\r?\n/.test(trimmed))
            && (homeAnswerStartOffset(`${text.slice(0, offset + lead)}\n${trimmed}`, finalCut) ?? 0) > offset + lead + 1) {
            answerBlock = index;
          } else if (answersOnly && index === parts.length - 1 && !finalCut && trimmed.length > 0
            && ('<worka:answer>'.startsWith(trimmed) || /^<worka:answer>[ \t]*\r?$/.test(trimmed))) {
            withholdTail = true;
          }
          offset += parts[index]!.length;
        }
        if (answerBlock > 0 || withholdTail) {
          commentary = new Set([
            ...(commentary ?? []),
            ...(answerBlock > 0 ? textIndices.slice(0, answerBlock) : []),
            ...(withholdTail ? [textIndices.at(-1)!] : []),
          ]);
        }
      }
      if (!commentary?.size) return rawBlocks;
      return rawBlocks.map((block, idx) => {
        if (!commentary!.has(idx) || !object(block)) return block;
        if (block.kind === 'text') return { ...block, kind: 'reasoning' as const };
        if (block.kind === 'image') return { kind: 'reasoning' as const, text: '' };
        return block;
      });
    };
    const finished = object(final) || data.value.status === 'settled' ? this.finishedBlocks : undefined;
    // Demote provider commentary to reasoning universally so non-Home sessions fold
    // it into turn-process while Home's answer filter drops reasoning in one step.
    const display = (rawBlocks: unknown, cache?: WeakMap<object, BlockCache>) => {
      const normalized = demoteCommentary(rawBlocks);
      const rawText = Array.isArray(normalized)
        ? normalized.filter(b => object(b) && b.kind === 'text' && typeof b.text === 'string').map(b => (b as { text: string }).text).join('')
        : '';
      const answer = answersOnly ? projectHomeNotebookText(rawText, { final: finalCut }) : undefined;
      const markedAnswer = answer?.answerStarted === true;
      const reveal = !answersOnly || this.canRevealAnswer(context.sessionId!, data.turn, position.seq, markedAnswer, interrupted);
      const project = (text: string, last: boolean, kind: 'text' | 'reasoning') => {
        // Reuse the full-body parse on the hot streaming path. A silent tail
        // also suppresses earlier native parts, not just the last prefix.
        if (answer && kind === 'text' && (last || !answer.text)) return answer.text;
        const cleaned = this.privateText(context.sessionId, data.turn, text, position, last, markedAnswer && kind === 'text');
        return kind === 'reasoning' ? separateConcatenatedReasoningHeadings(cleaned) : cleaned;
      };
      return projectBlocks(answersOnly ? homeAnswerBlocks(normalized, reveal) : normalized, project, this.formatText, cache);
    };
    const blocks = display(data.value.blocks, finished);
    const finalBlocks = object(final) ? display(final.blocks, this.finishedBlocks) : undefined;
    if (blocks === data.value.blocks && (!object(final) || finalBlocks === final.blocks)) return data;
    return { ...data, value: { ...data.value, blocks,
      ...(object(final) ? { finalNode: finalBlocks === final.blocks ? final : { ...final, blocks: finalBlocks } } : {}),
    } } as ConversationLocationData;
  };

  viewNode = (node: ConversationViewNode, context?: { sessionId?: string }): ConversationViewNode => {
    const home = Boolean(context?.sessionId && this.isHome(context.sessionId));
    const kind: string = node.kind;
    if (kind === 'relay-codex-process' || (kind === 'relay-codex-activity' && !home)) {
      if (home) return hideNode(node);
      const normalized = kind === 'relay-codex-process' ? normalizeCodexProcessState(node.data, true) : presentWorkbenchActivity(node.data);
      return normalized === node.data ? node : { ...node, data: normalized } as ConversationViewNode;
    }
    if (this.finalAnswersOnly && home && HOME_HIDDEN_NODE_KINDS.has(node.kind as string)) return hideNode(node);
    if (!object(node.data)) return node;
    if (notebookContext(node.data.source)) return { ...node, visibility: 'hidden', data: { ...node.data, content: [] } } as ConversationViewNode;
    if (node.kind === 'turn-error' || node.kind === 'model-retry' || node.kind === 'turn-process') {
      const locatedTurn = (node as { location?: { turn?: { turn?: unknown } } }).location?.turn?.turn;
      const turnNumber = typeof node.data.turn === 'number' ? node.data.turn : typeof locatedTurn === 'number' ? locatedTurn : undefined;
      const meta = turnNumber !== undefined ? this.metadata(context?.sessionId) : undefined;
      const hasHuman = meta?.hasHumanInput === true
        || (meta?.hasHumanInput === undefined && Boolean(context?.sessionId && this.binding(context.sessionId)?.eventSource?.getSnapshot().entries.some(
          ({ event }) => event.type === 'user/message' && object(event.data) && isHumanTurnInput(event.data.source),
        )));
      if (turnNumber !== undefined && (home || hasHuman) && meta?.turns?.[String(turnNumber)]?.backgroundFailure === true) {
        return hideNode(node);
      }
    }
    // Suppress intermediate Home steps, silent tails and non-question context at
    // the display boundary. Keep the native assistant registration intact: it
    // owns presentation hooks and child slots.
    if (this.finalAnswersOnly && home) {
      if (node.kind === 'command' && node.data.name === 'compact') return hideNode(node);
      if (node.kind === 'assistant-step' && Array.isArray(node.data.blocks)
        && !node.data.blocks.some(block => object(block) && block.kind === 'text' && typeof block.text === 'string' && block.text.trim())) {
        return hideNode(node);
      }
      if (node.kind === 'turn-tail' && !node.data.closing) return hideNode(node);
      if ((node.kind === 'context' || node.kind === 'turn-trigger')
        && nativeMessagePresentation(node.data.source, node.data.content) === undefined) {
        return hideNode(node);
      }
    }
    const source = node.data.source;
    if (!context?.sessionId || !this.isHome(context.sessionId) || !object(source) || source.kind !== 'runtime-context' ||
      source.form !== 'snapshot' || !Array.isArray(source.sections)) return node;
    const privateSections = source.sections.filter(section => object(section) && typeof section.name === 'string' &&
      (section.name.startsWith('workbench:home-todos:')
        || section.name.startsWith('workbench:home-ambient:')
        || section.name.startsWith('workbench:home-supervision:')));
    if (!privateSections.length) return node;
    const content = Array.isArray(node.data.content) ? node.data.content.map(part => {
      if (!object(part) || typeof part.text !== 'string') return part;
      let text = part.text;
      for (const section of privateSections) if (typeof section.text === 'string' && section.text) text = text.replaceAll(section.text, '');
      return { ...part, text };
    }) : [];
    return { ...node, data: { ...node.data, content, source: { ...source, sections: source.sections.filter(section => !privateSections.includes(section)) } } } as ConversationViewNode;
  };

  register(registry: { registerDisplayProjection(value: ConversationDisplayProjection): () => void }) {
    this.unregister = registry.registerDisplayProjection({ id: 'worka-home-notebook',
      locationData: this.locationData, viewNode: this.viewNode, subscribe: this.subscribe });
    return this;
  }

  dispose() {
    this.unregister?.(); this.unregister = undefined;
    for (const watched of this.watched.values()) watched.stop();
    this.watched.clear(); this.stopHome(); this.listeners.clear();
  }
}

export function registerHomeNotebookProjection(ctx: Context, home: { isHome(id: string): boolean; subscribe(listener: () => void): () => void }) {
  const sessions = ctx.sessions as unknown as Pick<ISessions, 'binding'> & Partial<Pick<ISessions, 'refreshProjections'>>;
  return new HomeNotebookDisplayProjection(
    id => sessions.binding(id as SessionId),
    home.isHome,
    home.subscribe,
    homeMarkdownFormatter(() => window.parent.location.href),
    true,
    id => { void sessions.refreshProjections?.(id as SessionId)?.catch(() => {}); },
  ).register(ctx.uiConversation.events);
}
