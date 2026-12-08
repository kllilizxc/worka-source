import type { Context } from '@deepseek-ai/cordis';
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection';
import { z } from 'zod';
import { workaMarker } from './message-source';
import { isBackgroundWorkaInput, isHumanTurnInput } from './native-client/home-presentation';

export interface HomeTurnFinal {
  lastSeq?: number;
  finalSeq?: number;
  completed?: boolean;
  turnClosed?: boolean;
  backgroundFailure?: boolean;
  steeredFinalSeqs?: number[];
  commentaryIndices?: number[];
  commentaryBySeq?: Record<string, number[]>;
}

/** Only message identities are retained; notebook text stays in the native log. */
export interface HomeFinalMessages {
  turns: Record<string, HomeTurnFinal>;
  hasHumanInput?: boolean;
  openTurn?: number;
  openTurnInterrupted?: boolean;
  openTurnToolAfterLast?: boolean;
  openTurnHuman?: boolean;
  openTurnWorka?: boolean;
}
declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionStateMap { workaHomeFinal: HomeFinalMessages }
  interface SessionProjectionMap { workaHomeFinal: HomeFinalMessages }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** Read OpenAI/Codex per-block phase metadata (`commentary` vs `final_answer`) when present. */
export function readCodexBlockPhases(source: unknown): ReadonlyMap<number, 'commentary' | 'final_answer'> | undefined {
  const pres = asRecord(asRecord(asRecord(asRecord(source)?.replayState)?.response)?.codexPresentation);
  if (pres?.version !== 1 || !Array.isArray(pres.blocks)) return undefined;
  const phases = new Map<number, 'commentary' | 'final_answer'>();
  for (const candidate of pres.blocks) {
    const block = asRecord(candidate);
    if (!block || typeof block.index !== 'number' || !Number.isSafeInteger(block.index) || block.index < 0) continue;
    if (block.phase === 'commentary' || block.phase === 'final_answer') phases.set(block.index, block.phase);
  }
  return phases.size ? phases : undefined;
}

export function codexCommentaryBlockIndices(content: unknown, source?: unknown): number[] {
  if (!Array.isArray(content)) return [];
  const phases = readCodexBlockPhases(source);
  if (!phases) return [];
  let lastFinal = -1;
  content.forEach((part, idx) => {
    const p = asRecord(part);
    if (p?.type === 'text' && phases.get(idx) === 'final_answer' && typeof p.text === 'string' && p.text.trim()) {
      lastFinal = idx;
    }
  });
  const hasExplicitFinal = lastFinal >= 0 || [...phases.values()].includes('final_answer');
  const indices: number[] = [];
  content.forEach((part, idx) => {
    const p = asRecord(part);
    if (p?.type === 'image') {
      if (lastFinal >= 0 && idx < lastFinal) indices.push(idx);
      return;
    }
    if (p?.type !== 'text') return;
    const phase = phases.get(idx);
    if (lastFinal >= 0 ? idx !== lastFinal : hasExplicitFinal ? phase !== 'final_answer' : phase === 'commentary') indices.push(idx);
  });
  return indices;
}

export function filterCodexAnswerContent<T>(content: readonly T[], source?: unknown): readonly T[] {
  const skip = codexCommentaryBlockIndices(content, source);
  if (!skip.length) return content;
  const skipSet = new Set(skip);
  return content.filter((_part, idx) => !skipSet.has(idx));
}

/**
 * Identify text block indices that belong to intermediate process commentary rather than
 * the step's visible response: explicit `codexPresentation` commentary first, otherwise
 * earlier text blocks superseded by subsequent reasoning/tool blocks and a later text block.
 * Never marks all text blocks so an interrupted or commentary-only step stays readable.
 */
export function supersededCommentaryIndices(
  blocks: readonly unknown[],
  sourceContent?: unknown,
  sourceMeta?: unknown,
  fallbackIndices?: readonly number[],
): ReadonlySet<number> | undefined {
  let candidates = sourceContent !== undefined
    ? codexCommentaryBlockIndices(sourceContent, sourceMeta)
    : [];
  if (!candidates.length && fallbackIndices?.length) {
    candidates = [...fallbackIndices];
  }
  if (!candidates.length) {
    let lastTextIdx = -1;
    for (let i = blocks.length - 1; i >= 0; i--) {
      const b = asRecord(blocks[i]);
      if (b?.kind === 'text' && typeof b.text === 'string' && b.text.trim()) {
        lastTextIdx = i;
        break;
      }
    }
    if (lastTextIdx > 0) {
      let seenProcessAfter = false;
      const inferred: number[] = [];
      for (let i = lastTextIdx - 1; i >= 0; i--) {
        const b = asRecord(blocks[i]);
        if (!b) continue;
        if (b.kind === 'tool-call' || (b.kind === 'reasoning' && typeof b.text === 'string' && b.text.trim())) {
          seenProcessAfter = true;
        } else if (seenProcessAfter && b.kind === 'text') {
          inferred.push(i);
        }
      }
      candidates = inferred;
    }
  }
  if (!candidates.length) return undefined;
  const skip = new Set(candidates);
  const retainsVisibleAnswer = blocks.some((b, idx) => {
    if (skip.has(idx)) return false;
    const rec = asRecord(b);
    return rec?.kind === 'text' && typeof rec.text === 'string' && rec.text.trim().length > 0;
  });
  return retainsVisibleAnswer ? skip : undefined;
}

export function assistantTextParts(content: unknown, source?: unknown): string[] {
  if (!Array.isArray(content) || content.some(part => part && typeof part === 'object' && (part as { type?: unknown }).type === 'tool-call')) return [];
  const filtered = filterCodexAnswerContent(content, source);
  return filtered.flatMap(part => part && typeof part === 'object' && (part as { type?: unknown }).type === 'text'
    && typeof (part as { text?: unknown }).text === 'string' && (part as { text: string }).text ? [(part as { text: string }).text] : []);
}
function isTurnExchangeInput(source: unknown): boolean {
  const s = asRecord(source);
  if (!s) return false;
  if (s.kind === 'user') return true;
  const marker = workaMarker(s);
  return s.kind === 'worka'
    && Boolean(marker?.startsWith('workbench/') && !marker.startsWith('workbench/context/'))
    && !s.modelSwitch && !s.initialization && !s.continuation;
}

function isNonRelayToolEvent(event: { type: string; data: unknown }): boolean {
  if (event.type !== 'tool/call' && event.type !== 'tool/ptc-dispatch') return false;
  const name = asRecord(event.data)?.name;
  return name !== 'relay_codex_activity' && name !== 'relay_claude_activity';
}

export function projectHomeFinal(state: HomeFinalMessages, event: { type: string; seq?: number; data: unknown }): HomeFinalMessages {
  const data = event.data as {
    turn?: unknown;
    interrupted?: unknown;
    source?: unknown;
    reason?: { kind?: string };
    message?: { content?: unknown; source?: unknown };
  } | undefined;
  const openInputFlags = (s: HomeFinalMessages) => ({
    ...(s.hasHumanInput ? { hasHumanInput: true } : {}),
    ...(s.openTurnHuman ? { openTurnHuman: true } : {}),
    ...(s.openTurnWorka ? { openTurnWorka: true } : {}),
  });
  const humanFlag = (s: HomeFinalMessages) => (s.hasHumanInput ? { hasHumanInput: true } : {});
  if (event.type === 'turn/start' && typeof data?.turn === 'number') {
    return { turns: state.turns, ...humanFlag(state), openTurn: data.turn };
  }
  if (event.type === 'user/message') {
    const activeTurn = typeof data?.turn === 'number' ? data.turn : state.openTurn;
    const onOpenTurn = activeTurn !== undefined && activeTurn === state.openTurn;
    const seenHuman = isHumanTurnInput(data?.source);
    const hasHumanInput = Boolean(state.hasHumanInput || seenHuman);
    const nextHuman = Boolean(state.openTurnHuman || (onOpenTurn && seenHuman));
    const nextWorka = Boolean(state.openTurnWorka || (onOpenTurn && isBackgroundWorkaInput(data?.source)));
    const flags = {
      ...(hasHumanInput ? { hasHumanInput: true } : {}),
      ...(nextHuman ? { openTurnHuman: true } : {}),
      ...(nextWorka ? { openTurnWorka: true } : {}),
    };
    if (activeTurn !== undefined && isTurnExchangeInput(data?.source)) {
      const turn = String(activeTurn), previous = state.turns[turn];
      if (previous?.lastSeq !== undefined && previous.finalSeq === undefined
        && !state.openTurnInterrupted && !state.openTurnToolAfterLast) {
        const steeredFinalSeqs = previous.steeredFinalSeqs?.includes(previous.lastSeq)
          ? previous.steeredFinalSeqs
          : [...(previous.steeredFinalSeqs ?? []), previous.lastSeq];
        const commentaryBySeq = previous.commentaryIndices?.length
          ? { ...previous.commentaryBySeq, [String(previous.lastSeq)]: previous.commentaryIndices }
          : previous.commentaryBySeq;
        const { lastSeq: _last, commentaryIndices: _comm, ...rest } = previous;
        return {
          turns: {
            ...state.turns,
            [turn]: {
              ...rest,
              steeredFinalSeqs,
              ...(commentaryBySeq ? { commentaryBySeq } : {}),
            },
          },
          openTurn: activeTurn,
          ...flags,
        };
      }
    }
    if (hasHumanInput !== Boolean(state.hasHumanInput) || nextHuman !== Boolean(state.openTurnHuman) || nextWorka !== Boolean(state.openTurnWorka)) {
      return { ...state, ...flags };
    }
    return state;
  }
  if (isNonRelayToolEvent(event)) {
    const activeTurn = typeof data?.turn === 'number' ? data.turn : state.openTurn;
    if (activeTurn !== undefined) {
      const previous = state.turns[String(activeTurn)];
      if (previous?.lastSeq !== undefined && previous.finalSeq === undefined) {
        return {
          turns: state.turns,
          ...humanFlag(state),
          openTurn: activeTurn,
          ...(state.openTurnInterrupted ? { openTurnInterrupted: true } : {}),
          openTurnToolAfterLast: true,
          ...(activeTurn === state.openTurn ? openInputFlags(state) : {}),
        };
      }
    }
    return state;
  }
  if (typeof data?.turn !== 'number') return state;
  const turn = String(data.turn), previous = state.turns[turn];
  if (event.type === 'assistant/message' && typeof event.seq === 'number'
    && (data.message?.content === undefined || assistantTextParts(data.message.content, data.message?.source).length > 0)) {
    const commentaryIndices = codexCommentaryBlockIndices(data.message?.content, data.message?.source);
    const interrupted = data.interrupted === true;
    const commentaryBySeq = previous?.steeredFinalSeqs?.length && commentaryIndices.length
      ? { ...previous.commentaryBySeq, [String(event.seq)]: commentaryIndices }
      : previous?.commentaryBySeq;
    return {
      turns: {
        ...state.turns,
        [turn]: {
          ...(previous?.steeredFinalSeqs?.length ? { steeredFinalSeqs: previous.steeredFinalSeqs } : {}),
          lastSeq: event.seq,
          ...(commentaryIndices.length ? { commentaryIndices } : {}),
          ...(commentaryBySeq ? { commentaryBySeq } : {}),
        },
      },
      ...humanFlag(state),
      openTurn: data.turn,
      ...(interrupted ? { openTurnInterrupted: true } : {}),
      ...(data.turn === state.openTurn ? openInputFlags(state) : {}),
    };
  }
  if (event.type === 'turn/end') {
    const keepOtherOpen = state.openTurn !== undefined && state.openTurn !== data.turn;
    const openFields = keepOtherOpen
      ? {
          openTurn: state.openTurn,
          ...(state.openTurnInterrupted ? { openTurnInterrupted: true } : {}),
          ...(state.openTurnToolAfterLast ? { openTurnToolAfterLast: true } : {}),
          ...openInputFlags(state),
        }
      : humanFlag(state);
    const reasonKind = data.reason?.kind;
    const backgroundFailure = !keepOtherOpen && state.openTurn === data.turn
      && Boolean(state.openTurnWorka) && !state.openTurnHuman
      && reasonKind !== undefined && reasonKind !== 'completed';
    if (!previous) {
      if (!backgroundFailure) return keepOtherOpen || state.openTurn === undefined ? state : { turns: state.turns, ...humanFlag(state) };
      return { turns: { ...state.turns, [turn]: { turnClosed: true, backgroundFailure: true } }, ...openFields };
    }
    const settled: HomeTurnFinal = previous.lastSeq !== undefined
      ? {
          ...previous,
          finalSeq: previous.lastSeq,
          ...(reasonKind === 'completed' ? { completed: true } : {}),
          ...(backgroundFailure ? { backgroundFailure: true } : {}),
        }
      : {
          ...previous,
          turnClosed: true,
          ...(backgroundFailure ? { backgroundFailure: true } : {}),
        };
    return { turns: { ...state.turns, [turn]: settled }, ...openFields };
  }
  return state;
}
type FinalEvent = { type: string; seq: number; data: unknown };

function hasRelayActivityEnvelope(event: FinalEvent): boolean {
  if (event.type !== 'assistant/message') return false;
  const content = (asRecord(asRecord(event.data)?.message))?.content;
  return Array.isArray(content) && content.some(part => {
    const p = asRecord(part);
    return p?.type === 'tool-call' && (p.name === 'relay_codex_activity' || p.name === 'relay_claude_activity');
  });
}

/** Share the native final-identity fold across all completed exchanges in a turn.
 * The end hook may run before its projection notification or snapshot append;
 * fold that same event explicitly instead of depending on callback order. */
export function completedHomeMessages<T extends FinalEvent>(events: readonly T[], ended: FinalEvent): T[] {
  const data = ended.data as { turn?: unknown; reason?: { kind?: string } } | undefined;
  if (ended.type !== 'turn/end' || !Number.isSafeInteger(ended.seq)
    || typeof data?.turn !== 'number' || data.reason?.kind !== 'completed') return [];
  let state: HomeFinalMessages = { turns: {} };
  const turnEvents: T[] = [];
  let inTargetTurn = false;
  for (const event of events) {
    if (!Number.isSafeInteger(event.seq) || event.seq > ended.seq) continue;
    const value = event.data as { turn?: unknown } | undefined;
    if (typeof value?.turn === 'number') {
      inTargetTurn = value.turn === data.turn && event.type !== 'turn/end';
      if (value.turn === data.turn) {
        turnEvents.push(event);
        state = projectHomeFinal(state, event);
      }
    } else if (inTargetTurn) {
      turnEvents.push(event);
      state = projectHomeFinal(state, event);
    }
  }
  const final = projectHomeFinal(state, ended).turns[String(data.turn)];
  if (!final) return [];
  const seqs = [...(final.steeredFinalSeqs ?? [])];
  if (final.completed && final.finalSeq !== undefined) {
    const trailing = turnEvents.filter(event => event.seq > final.finalSeq!);
    const blockedByTool = trailing.some(event => event.type === 'tool/call' || event.type === 'tool/result' || event.type === 'tool/ptc-dispatch')
      && !trailing.some(hasRelayActivityEnvelope);
    if (!blockedByTool && !seqs.includes(final.finalSeq)) seqs.push(final.finalSeq);
  }
  return seqs.flatMap(seq => {
    const found = turnEvents.find(event => event.type === 'assistant/message' && event.seq === seq
      && (event.data as { interrupted?: unknown } | undefined)?.interrupted !== true);
    return found ? [found] : [];
  });
}

export function completedHomeMessage<T extends FinalEvent>(events: readonly T[], ended: FinalEvent): T | undefined {
  return completedHomeMessages(events, ended).at(-1);
}

export function installHomeFinalProjection(ctx: Context): () => void {
  const schema = z.object({
    turns: z.record(z.string(), z.object({
      lastSeq: z.number().optional(),
      finalSeq: z.number().optional(),
      completed: z.boolean().optional(),
      turnClosed: z.boolean().optional(),
      backgroundFailure: z.boolean().optional(),
      steeredFinalSeqs: z.array(z.number()).optional(),
      commentaryIndices: z.array(z.number()).optional(),
      commentaryBySeq: z.record(z.string(), z.array(z.number())).optional(),
    })),
    hasHumanInput: z.boolean().optional(),
    openTurn: z.number().optional(),
    openTurnInterrupted: z.boolean().optional(),
    openTurnToolAfterLast: z.boolean().optional(),
    openTurnHuman: z.boolean().optional(),
    openTurnWorka: z.boolean().optional(),
  }) as unknown as ProjectionDefinition<'workaHomeFinal'>['stateSchema'];
  // Rebuild cached identities from the durable log so old histories also know
  // whether their assistant messages belong to completed exchanges (including
  // answers preceding mid-turn steered user inputs) and strip commentary blocks.
  return ctx.sessionProjections.register({ key: 'workaHomeFinal', stateVersion: 7, stateSchema: schema,
    init: () => ({ turns: {} }), apply: projectHomeFinal, wire: { viewSchema: schema, view: (state: HomeFinalMessages) => state },
  } satisfies ProjectionDefinition<'workaHomeFinal', HomeFinalMessages>);
}
