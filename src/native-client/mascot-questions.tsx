import { useLayoutEffect, useRef } from 'react';
import type { Context } from '@deepseek-ai/cordis';
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client';
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots';
import type { SessionId } from '@deepseek-ai/dsh-session/types';
import type { AskUserQuestionItem } from '@deepseek-ai/dsh-user-questions/types';
import { NATIVE_QUESTION_ANSWER_EVENT, validNativeQuestionAnswer } from '../native-question-answer-contract';
import type { NativePresentation } from './presentation';

type Question = {
  kind: 'question'; key: string; sessionId: string; callId?: string;
  questions: readonly AskUserQuestionItem[]; review?: unknown;
};
type Observable = { getSnapshot(): unknown; subscribe(listener: () => void): () => void };
type Sessions = Pick<ISessions, 'binding'>;
type PendingStatus = { pendingInteraction?: unknown };
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
function questionPanel(value: unknown): value is Question {
  return record(value) && value.kind === 'question' && typeof value.key === 'string'
    && typeof value.sessionId === 'string' && (value.callId === undefined || typeof value.callId === 'string')
    && Array.isArray(value.questions);
}
function includesChoice(answers: unknown, question: Question): boolean {
  return Array.isArray(answers) && answers.some(answer => record(answer) && typeof answer.id === 'string'
    && Array.isArray(answer.selected) && question.questions.some(item => item.id === answer.id
      && item.options?.some(option => (answer.selected as unknown[]).includes(option.label))));
}

/** Keep a wide question inside the native viewport even when the face is near either edge. */
export function mascotQuestionPlacement(viewportWidth: number, seat: { left: number; width: number }, gutter = 16) {
  const width = Math.max(0, Math.min(560, viewportWidth - 2 * gutter));
  const left = Math.max(gutter - seat.left, Math.min(seat.width / 2 - width / 2, viewportWidth - gutter - seat.left - width));
  return { width, left };
}
type Track = {
  question: Question; binding: ReturnType<NativePresentation['bindQuestion']>;
  visible: boolean; received: boolean;
  candidate?: { source: Observable; hasChoice: boolean; stop(): void };
};

/**
 * Decorate the original native panels and observe their explicit submission
 * receipt. No carrier, draft, answer method or Session ownership is replaced.
 */
export function observeMascotQuestions(root: HTMLElement, sessions: Sessions, state: NativePresentation,
  statuses: () => Iterable<PendingStatus>) {
  const tracks = new Map<string, Track>(), decorated = new Set<HTMLElement>(), seats = new Set<HTMLElement>();
  let disposed = false, queued = false;
  const active = () => Boolean(state.getSnapshot().chrome.mascot && state.getSnapshot().chrome.home
    && !state.getSnapshot().chrome.annotating && state.getSnapshot().layout !== 'window');
  const refresh = () => {
    if (disposed || queued) return;
    queued = true;
    queueMicrotask(() => { queued = false; if (!disposed) reconcile(); });
  };
  const stopCandidate = (track: Track) => { track.candidate?.stop(); track.candidate = undefined; };
  const remove = (key: string, track: Track) => { tracks.delete(key); stopCandidate(track); track.binding.dispose(); };
  const complete = (track: Track, hasChoice: boolean) => {
    if (track.received || !active()) return;
    track.received = true; stopCandidate(track);
    // Deliver success before withdrawing pending so the host sees one change.
    if (hasChoice) track.binding.answerReceived();
    track.binding.dispose();
  };
  const confirmTimed = (track: Track, changed = false) => {
    const candidate = track.candidate;
    if (!candidate) return;
    const view = candidate.source.getSnapshot();
    if (!record(view) || !Array.isArray(view.active) || !Array.isArray(view.settled)) return;
    const settled = view.settled.find(row => record(row) && row.callId === track.question.callId);
    if (record(settled)) { complete(track, candidate.hasChoice && includesChoice(settled.answers, track.question)); return; }
    const pending = view.active.find(row => record(row) && row.callId === track.question.callId);
    // Local waterfall resolution can lose a race with the Host deadline. The
    // native form handles resubmission; a continued/failed call is no receipt.
    if (record(pending) && pending.state === 'continued' || changed && !pending) {
      stopCandidate(track);
      if (!track.visible) track.binding.dispose();
    }
  };
  const answer = (event: Event) => {
    const detail: unknown = (event as CustomEvent).detail;
    if (!active() || !validNativeQuestionAnswer(detail)) return;
    const track = tracks.get(detail.key);
    if (!track || track.received || track.question.sessionId !== detail.sessionId
      || track.question.callId !== detail.callId) return;
    if (detail.callId === undefined || detail.channel === 'rpc') { complete(track, detail.hasChoice); return; }
    // A fresh event from this exact native form provides the causal baseline.
    // Historical settled rows alone never arm this observer.
    stopCandidate(track);
    const source = sessions.binding(detail.sessionId as SessionId)?.session.projections.faceOf('userQuestions');
    if (!source) return;
    track.candidate = { source, hasChoice: detail.hasChoice, stop: source.subscribe(() => { confirmTimed(track, true); refresh(); }) };
    confirmTimed(track);
  };
  const decorate = (panel: HTMLElement, takeover: boolean) => {
    panel.toggleAttribute('data-worka-mascot-question', true);
    panel.toggleAttribute('data-worka-question-takeover', takeover);
    decorated.add(panel);
    if (!takeover) return;
    const seat = panel.closest<HTMLElement>('[data-conversation-region="composer"]');
    if (!seat) return;
    seat.toggleAttribute('data-worka-question-seat', true);
    if (!seats.has(seat)) { seats.add(seat); resized.observe(seat); }
    const viewportWidth = root.ownerDocument.documentElement.clientWidth || root.ownerDocument.defaultView?.innerWidth || 0;
    const geometry = mascotQuestionPlacement(viewportWidth, seat.getBoundingClientRect());
    for (const [name, value] of [['--worka-question-width', `${geometry.width}px`], ['--worka-question-left', `${geometry.left}px`]] as const)
      if (panel.style.getPropertyValue(name) !== value) panel.style.setProperty(name, value);
  };
  const undecorate = (panel: HTMLElement) => {
    panel.removeAttribute('data-worka-mascot-question'); panel.removeAttribute('data-worka-question-takeover');
    panel.style.removeProperty('--worka-question-width'); panel.style.removeProperty('--worka-question-left'); decorated.delete(panel);
  };
  function reconcile() {
    const questions = new Map<string, Question>();
    if (active()) for (const status of statuses()) if (questionPanel(status.pendingInteraction)) questions.set(status.pendingInteraction.key, status.pendingInteraction);
    const visible = new Set<string>(), panels = new Set<HTMLElement>(), liveSeats = new Set<HTMLElement>();
    for (const panel of root.querySelectorAll<HTMLElement>('[data-question-key]')) {
      const question = questions.get(panel.dataset.questionKey!);
      if (!question || panel.closest<HTMLElement>('[data-chain-overlay-fallback]')?.style.display === 'none') continue;
      const takeover = !panel.closest('[data-worka-home-interaction]');
      decorate(panel, takeover); panels.add(panel);
      if (takeover) { const seat = panel.closest<HTMLElement>('[data-conversation-region="composer"]'); if (seat) liveSeats.add(seat); }
      if (question.review !== undefined) continue;
      visible.add(question.key);
      const existing = tracks.get(question.key);
      if (existing) {
        if (!existing.visible && !existing.received && !existing.candidate)
          existing.binding = state.bindQuestion(JSON.stringify([question.sessionId, question.key]));
        existing.visible = true;
      } else tracks.set(question.key, { question, visible: true, received: false,
        binding: state.bindQuestion(JSON.stringify([question.sessionId, question.key])) });
    }
    for (const panel of decorated) if (!panels.has(panel)) undecorate(panel);
    for (const seat of seats) if (!liveSeats.has(seat)) { seat.removeAttribute('data-worka-question-seat'); resized.unobserve(seat); seats.delete(seat); }
    for (const [key, track] of tracks) {
      confirmTimed(track);
      if (!active()) { remove(key, track); continue; }
      if (visible.has(key)) continue;
      track.visible = false;
      // The success continuation may run after React removed the panel. Its
      // binding stays eligible for a receipt after pending is withdrawn.
      if (!track.candidate) track.binding.dispose();
    }
    // Closed panels carry no subscriptions except a submitted timed candidate.
    // Keep a bounded receipt window for late continuations in this UI scope.
    if (tracks.size > 64) for (const [key, track] of tracks) {
      if (!track.visible) remove(key, track);
      if (tracks.size <= 64) break;
    }
  }
  const mutations = new MutationObserver(refresh);
  mutations.observe(root, { childList: true, subtree: true, attributes: true,
    attributeFilter: ['data-question-key', 'data-worka-mascot', 'data-worka-window'] });
  const resized = new ResizeObserver(refresh); resized.observe(root);
  root.ownerDocument.addEventListener(NATIVE_QUESTION_ANSWER_EVENT, answer);
  root.ownerDocument.defaultView?.addEventListener('resize', refresh);
  const stopState = state.subscribe(refresh);
  refresh();
  return { refresh, dispose() {
    if (disposed) return; disposed = true;
    mutations.disconnect(); resized.disconnect(); stopState();
    root.ownerDocument.removeEventListener(NATIVE_QUESTION_ANSWER_EVENT, answer);
    root.ownerDocument.defaultView?.removeEventListener('resize', refresh);
    for (const [key, track] of tracks) remove(key, track);
    for (const panel of decorated) undecorate(panel);
    for (const seat of seats) seat.removeAttribute('data-worka-question-seat');
  } };
}

/** The resident dock remains mounted beneath a native composer takeover. */
export function registerMascotQuestions(ctx: Context, state: NativePresentation) {
  const sessions = ctx.sessions as unknown as Sessions;
  function QuestionReporter(props: PropsRuntime<'conversation.input.dock'>) {
    const statuses = props.useSessionStatus(value => value);
    const latest = useRef(statuses); latest.current = statuses;
    const anchor = useRef<HTMLSpanElement>(null);
    const observer = useRef<ReturnType<typeof observeMascotQuestions> | undefined>(undefined);
    useLayoutEffect(() => {
      const root = anchor.current?.closest<HTMLElement>('[data-worka-embedded]');
      if (!root || typeof sessions?.binding !== 'function') return;
      const current = observeMascotQuestions(root, sessions, state, () => latest.current.values());
      observer.current = current;
      return () => { current.dispose(); if (observer.current === current) observer.current = undefined; };
    }, [props.sessionId]);
    useLayoutEffect(() => { observer.current?.refresh(); }, [statuses]);
    return <span ref={anchor} hidden data-worka-question-observer="" />;
  }
  return ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
    name: 'conversation.input.dock', id: 'worka-mascot-questions', order: -90,
  }, QuestionReporter));
}
