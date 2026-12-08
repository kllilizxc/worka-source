/** Display policy only. It never edits the native session log. */
export type HomeAnswerIdentity = {
  lastSeq?: number;
  finalSeq?: number;
  completed?: boolean;
  turnClosed?: boolean;
  steeredFinalSeqs?: readonly number[];
  commentaryIndices?: readonly number[];
  commentaryBySeq?: Readonly<Record<string, readonly number[]>>;
};

export function isHomeFinalAnswer(state: HomeAnswerIdentity | undefined, seq: number | undefined): boolean {
  if (seq === undefined || !state) return false;
  if (state.steeredFinalSeqs?.includes(seq)) return true;
  return state.completed === true && state.finalSeq === seq;
}

export function isHomeFinalCut(state: HomeAnswerIdentity | undefined, seq: number | undefined): boolean {
  if (seq === undefined || !state) return false;
  return state.finalSeq === seq || Boolean(state.steeredFinalSeqs?.includes(seq));
}

export function isSupersededTurnMessage(state: HomeAnswerIdentity | undefined, seq: number | undefined): boolean {
  if (seq === undefined || !state || isHomeFinalCut(state, seq)) return false;
  return state.lastSeq !== undefined && state.lastSeq > seq || state.finalSeq !== undefined || state.turnClosed === true;
}

export function turnCommentaryIndices(state: HomeAnswerIdentity | undefined, seq: number | undefined): readonly number[] | undefined {
  if (!state) return undefined;
  if (seq !== undefined) {
    const bySeq = state.commentaryBySeq?.[String(seq)];
    if (bySeq?.length) return bySeq;
  }
  return state.commentaryIndices?.length
    && (seq === undefined || state.lastSeq === seq || state.finalSeq === seq)
    ? state.commentaryIndices
    : undefined;
}

const emptyBlocks: readonly unknown[] = Object.freeze([]);
const textBlocks = new WeakMap<object, readonly unknown[]>();

/** Keep native Markdown answer blocks and links; never hand reasoning or tools to the Home renderer. */
export function homeAnswerBlocks(blocks: unknown, final: boolean): unknown {
  if (!final || !Array.isArray(blocks)) return emptyBlocks;
  const cached = textBlocks.get(blocks);
  if (cached) return cached;
  const filtered = blocks.filter(block => block && typeof block === 'object' && block.kind === 'text');
  const result = filtered.length === blocks.length ? blocks : filtered.length ? filtered : emptyBlocks;
  textBlocks.set(blocks, result);
  return result;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export function isHumanTurnInput(source: unknown): boolean {
  const s = asRecord(source);
  if (!s) return false;
  if (s.kind === 'user' || s.kind === 'user-question-reply') return true;
  return s.kind === 'worka' && asRecord(s.noteMessage)?.userApproved === true;
}

export function isBackgroundWorkaInput(source: unknown): boolean {
  const s = asRecord(source);
  return s?.kind === 'worka' && asRecord(s.noteMessage)?.userApproved !== true;
}

export const HOME_TYPING_DELAY_MS = 1_500;
export function homeTypingDelay(startedAt: number, now: number): number {
  return Math.max(0, HOME_TYPING_DELAY_MS - Math.max(0, now - startedAt));
}

export function homePlaceholder(locale: string): string {
  return locale.toLowerCase().startsWith('en') ? "What's on your mind?" : '有什么想聊的？';
}
