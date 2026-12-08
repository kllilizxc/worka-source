import { useHostLocale } from './locales';
import { ui } from './ui-copy';
import { relativeTime } from './view-model';
import { useLayoutEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { ConversationBubbleSurface } from '../shared/ConversationBubbleSurface';
import '../shared/conversation-bubble.css';
import '../shared/running-ring.css';
import { conversationAccent, conversationIdentity } from './conversation-identity';
import type { SessionSummary, NoteSummary, SessionInteraction } from './api';
import './conversation-bubble.css';

type Point = { x: number; y: number };
export function conversationState(session: SessionSummary) {
  if (session.status === 'needs-input') return 'needs-input';
  if (session.status === 'running') return 'running';
  if (session.status === 'failed') return 'failed';
  if ((session.lastReplyAt ?? 0) > (session.seenReplyAt ?? 0)) return 'unread';
  return 'idle';
}
export function conversationForNote(note: NoteSummary, sessions: SessionSummary[]) {
  // The note conversation is a stable identity, not whichever delegation is busiest.
  return note.sessionId ? sessions.find(session => session.id === note.sessionId) : undefined;
}
/** Activity opens its conversation with the exact run as context; the main conversation keeps its identity. */
export function noteActivityEntry(note: NoteSummary, conversation?: SessionSummary, executionSession?: SessionSummary, interactions: readonly SessionInteraction[] = [], relatedSessions: readonly SessionSummary[] = []) {
  // Preview executions own long-lived servers, whose status is shown inside
  // the note. They are not pending conversation work or an attention request.
  const activeRun = note.activeRun?.id.startsWith('preview:') ? undefined : note.activeRun;
  const latestRun = note.latestRun?.id.startsWith('preview:') ? undefined : note.latestRun;
  const run = activeRun ?? (latestRun && ['failed', 'unknown', 'interrupted', 'needs-input'].includes(latestRun.status) ? latestRun : undefined);
  const pending = interactions.filter(item => !item.status || item.status === 'pending');
  const inputLabel = (sessionId?: string) => sessionId && pending.some(item => item.sessionId === sessionId && item.kind === 'approval') ? ui("待批准") : ui("待回复");
  const labels: Record<string, string> = { running: ui("运行中"), queued: ui("排队"), failed: ui("失败"), unknown: ui("未知"), interrupted: ui("中断"), stopping: ui("停止中"), unread: ui("查看回复") };
  const sessions = new Map<string, SessionSummary>();
  for (const session of [conversation, executionSession, ...relatedSessions]) {
    if (session && (session.id === note.sessionId || session.id === run?.sessionId || session.noteId === note.id)) sessions.set(session.id, session);
  }
  // Pending input and live conversation work take precedence over a queued or
  // historical receipt. A conversation cannot identify which queued request is
  // executing, so only a matching active run supplies execution context.
  const sessionEntry = (sessionId: string, state: 'needs-input' | 'running') => ({
    label: state === 'needs-input' ? inputLabel(sessionId) : labels[state], state, sessionId,
    runId: activeRun?.sessionId === sessionId && ['running', 'needs-input', 'stopping'].includes(activeRun.status) && (state === 'needs-input' || activeRun.status === 'running') ? activeRun.id : undefined,
    target: 'session' as const,
  });
  const waitingId = [...sessions.values()].find(session => session.status === 'needs-input' || pending.some(item => item.sessionId === session.id))?.id
    ?? pending.find(item => item.sessionId === note.sessionId || item.sessionId === run?.sessionId)?.sessionId;
  if (waitingId) return sessionEntry(waitingId, 'needs-input');
  const session = run?.sessionId ? sessions.get(run.sessionId) : undefined;
  const runEntry = (run: NonNullable<typeof activeRun>) => {
    const state = run.status;
    return { label: state === 'needs-input' ? inputLabel(run.sessionId) : labels[state] ?? state, state, sessionId: run.sessionId, runId: run.id, target: run.sessionId ? 'session' as const : 'note' as const };
  };
  if (run && (['running', 'stopping'].includes(run.status) || run.status === 'needs-input' && session?.status !== 'running')) return runEntry(run);
  const running = [...sessions.values()].find(session => session.status === 'running');
  if (running) return sessionEntry(running.id, 'running');
  if (run) return runEntry(run);
  if (conversation && conversationState(conversation) !== 'idle') {
    const state = conversationState(conversation);
    return { label: labels[state], state, sessionId: conversation.id, target: 'session' as const, runId: undefined };
  }
  return undefined;
}

export type NoteActivityEntry = NonNullable<ReturnType<typeof noteActivityEntry>>;

export const conversationStateLabel = { get 'needs-input'() { return ui("等你回复"); }, get running() { return ui("运行中"); }, get failed() { return ui("执行失败"); }, get unread() { return ui("有新回复"); }, get idle() { return ui("已收起"); } };

/** Bubbles that were on the canvas when it loaded just sit there; one that appears because its conversation just began arrives with a pop. */
const seenBubbles = new Set<string>();
const loadedAt = typeof performance === 'undefined' ? 0 : performance.now();
const LOADED_MS = 2500;
const FRESH_MS = 10_000;
const arrivesNow = (id: string, activityTime?: string) => !seenBubbles.has(id) && performance.now() - loadedAt > LOADED_MS
  && Date.now() - (Date.parse(activityTime ?? '') || 0) < FRESH_MS;

/** Full state remains available to tooltips and assistive technology. */
function conversationNote(session: SessionSummary, state: ReturnType<typeof conversationState>) {
  if (state !== 'idle') return conversationStateLabel[state];
  if (session.messageCount) return ui("{p0} 条消息", { p0: session.messageCount });
  // The list does not always carry a count; a conversation with something in it says when it last moved.
  return session.hasMessages ? relativeTime(session.updatedAt) || ui("对话") : ui("草稿");
}

/** The desktop needs a seat and its visible copy, not streaming conversation metadata. */
export type BubblePlacement = { id: string; canvasPosition: Point };
export type ConversationBubbleView = BubblePlacement & {
  title: string;
  state: ReturnType<typeof conversationState>;
  subtitle: string;
  identity: ReturnType<typeof conversationIdentity>;
};
export function conversationBubbleView(session: SessionSummary, selected = false): ConversationBubbleView {
  const state = conversationState(session);
  return { id: session.id, canvasPosition: session.canvasPosition!, title: session.title || ui("新对话"), state,
    subtitle: selected && state === 'idle' ? ui("当前对话") : conversationNote(session, state),
    identity: conversationIdentity(session.id, session.paletteId) };
}

export function ConversationBubble({ bubble, selected = false, crowded = false, pictureTheme, getActivityTime, getScale, onOpen, onMove, onRemove }: {
  bubble: ConversationBubbleView; selected?: boolean; crowded?: boolean; pictureTheme?: string;
  /** Read the current source only on mount, so an unseen bubble keeps its original arrival policy. */
  getActivityTime?: (id: string) => string | undefined;
  getScale: () => number; onOpen: (anchor: Point) => void;
  onMove: (position: Point) => Promise<void>; onRemove: () => void;
}) {
  useHostLocale();
  const element = useRef<HTMLDivElement>(null);
  const [draft, setDraft] = useState<Point>();
  const drag = useRef<{ start: Point; position: Point; scale: number; startedAt: number; pointerType: string; moved: boolean } | undefined>(undefined);
  const touchPicked = useRef(false);
  const suppressClick = useRef(false);
  const position = draft ?? bubble.canvasPosition;
  const { state, title, identity } = bubble;
  const note = bubble.subtitle;
  const [pop] = useState(() => arrivesNow(bubble.id, getActivityTime?.(bubble.id)));
  useLayoutEffect(() => { seenBubbles.add(bubble.id); }, [bubble.id]);
  const setPicked = (picked: boolean) => {
    touchPicked.current = picked;
    if (element.current) {
      if (picked) element.current.dataset.touchPicked = 'true';
      else delete element.current.dataset.touchPicked;
    }
  };
  return <ConversationBubbleSurface rootRef={element} className="canvas-conversation-bubble"
    sessionId={bubble.id} title={title} label={ui("选择对话：{p0}，{p1}", { p0: title, p1: note })}
    state={state} accent={conversationAccent(identity.palette)} glyph={identity.glyph} pictureTheme={pictureTheme}
    selected={selected} data-crowded={crowded || undefined} data-pop={pop || undefined}
    style={{ left: position.x, top: position.y }} onPointerDown={e => { if (e.pointerType !== 'touch' || touchPicked.current) e.stopPropagation(); }}
    openProps={{
      onPointerDown: e => {
        if (e.button !== 0) return;
        suppressClick.current = false;
        // Narrow screens place bubbles in the feed; gestures must not move canvas coordinates.
        drag.current = undefined;
        if (window.matchMedia?.('(max-width: 768px)').matches) { e.stopPropagation(); return; }
        if (e.pointerType !== 'touch' || touchPicked.current) e.stopPropagation();
        e.currentTarget.setPointerCapture(e.pointerId);
        drag.current = { start: { x: e.clientX, y: e.clientY }, position, scale: getScale(), startedAt: performance.now(), pointerType: e.pointerType, moved: false };
      },
      onPointerMove: e => {
        const current = drag.current;
        if (!current || !e.currentTarget.hasPointerCapture(e.pointerId)) return;
        const dx = e.clientX - current.start.x, dy = e.clientY - current.start.y;
        if (!current.moved && Math.hypot(dx, dy) > 5) {
          if (current.pointerType === 'touch' && !touchPicked.current) {
            e.currentTarget.releasePointerCapture(e.pointerId);
            drag.current = undefined;
            suppressClick.current = true;
            return;
          }
          current.moved = true;
        }
        if (current.moved && element.current) {
          element.current.dataset.dragging = '';
          element.current.style.left = `${current.position.x + dx / current.scale}px`;
          element.current.style.top = `${current.position.y + dy / current.scale}px`;
        }
      },
      onPointerUp: e => {
        const current = drag.current;
        if (!current) return;
        drag.current = undefined;
        if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
        delete element.current?.dataset.dragging;
        if (current.pointerType === 'touch') {
          if (touchPicked.current) {
            setPicked(false);
            suppressClick.current = true;
            if (current.moved) {
              const next = { x: current.position.x + (e.clientX - current.start.x) / current.scale, y: current.position.y + (e.clientY - current.start.y) / current.scale };
              setDraft(next);
              void onMove(next).finally(() => setDraft(undefined));
            }
          } else if (!current.moved && performance.now() - current.startedAt >= 450) {
            setPicked(true);
            suppressClick.current = true;
          }
          return;
        }
        if (current.moved) {
          suppressClick.current = true;
          const next = { x: current.position.x + (e.clientX - current.start.x) / current.scale, y: current.position.y + (e.clientY - current.start.y) / current.scale };
          setDraft(next);
          void onMove(next).finally(() => setDraft(undefined));
        }
      },
      onPointerCancel: () => {
        drag.current = undefined;
        setPicked(false);
        if (element.current) {
          delete element.current.dataset.dragging;
          element.current.style.left = `${bubble.canvasPosition.x}px`;
          element.current.style.top = `${bubble.canvasPosition.y}px`;
        }
        setDraft(undefined);
      },
      onClick: e => {
        if (e.detail !== 0 && suppressClick.current) { suppressClick.current = false; e.preventDefault(); return; }
        const rect = e.currentTarget.getBoundingClientRect();
        onOpen({ x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 });
      },
    }}
    remove={<button className="conversation-bubble-remove" aria-label={ui("从画布移除对话：{p0}", { p0: title })}
      title={ui("从画布移除，历史仍在最近对话")} onClick={onRemove}><X size={12} /></button>} />;
}

export function noteConversations(sessions: SessionSummary[], note: NoteSummary | undefined): SessionSummary[] {
  if (!note) return [];
  return sessions.filter((session) => session.noteId === note.id && (session.hasMessages === true || session.id === note.sessionId || session.status === 'running' || session.status === 'needs-input' || session.id === note.activeRun?.sessionId));
}
