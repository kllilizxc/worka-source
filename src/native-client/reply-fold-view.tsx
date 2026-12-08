import { createElement, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { Context } from '@deepseek-ai/cordis';
import type { ChatConversationViewNode } from '@deepseek-ai/dsh-client-ui-chat/client';
import type {
  ConversationDisplayProjection,
  ConversationNodeContext,
  ConversationViewNode,
} from '@deepseek-ai/dsh-client-ui-conversation/client';
import { appendFoldMarker, foldReply } from '../reply-fold';
import { useNativeCopy } from './messages';
import {
  beginReplyFoldTransition,
  commitReplyFoldTransition,
  findTurnAssistantSlot,
  resumeReplyFoldRail,
  type ReplyFoldTransition,
} from './reply-fold-motion';
import { attachReplyFoldRail, REPLY_FOLD_RAIL_STOPS } from './reply-fold-rail';

const FOLD_ORIGIN = 'https://fold.worka.invalid';
const REPLY_FOLD_STYLE_ID = 'worka-reply-fold-style';
const EMPTY_PLACEHOLDER_BLOCK = Object.freeze({ kind: 'reasoning' as const, text: '' });

const REPLY_FOLD_CSS = `
[data-worka-reply-fold-row] {
  position: relative;
  isolation: isolate;
}
[data-worka-reply-fold-host] {
  position: relative;
  box-sizing: border-box;
  padding-inline-end: var(--ui-control-sm);
}
html:has([data-worka-agent-bubbles="true"]) [data-worka-messages] [data-worka-reply-fold-host] { padding-inline-end: 0; }
[data-worka-reply-fold-anchor],
[data-worka-reply-fold-empty] { display: none; }
[data-worka-reply-fold-decoration] {
  position: absolute;
  inset: 0;
  color: var(--dsw-alias-label-secondary);
  pointer-events: none;
  transform-origin: 0 0;
}
[data-worka-reply-fold-decoration][data-worka-reply-fold-stacked] { position: fixed; z-index: -1; }
[data-worka-reply-fold-decoration] > [data-worka-reply-fold-rail] {
  position: absolute;
  inset: 0;
  z-index: -1;
  overflow: visible;
}
[data-worka-reply-fold-body] {
  display: none;
  fill: var(--worka-agent-bubble-fill, var(--dsw-alias-bg-module-platform, var(--background)));
}
html:has([data-worka-agent-bubbles="true"]) [data-worka-messages] [data-worka-reply-fold-surface],
html[data-worka-mascot-stack] [data-worka-reply-fold-surface] { background: transparent; }
html:has([data-worka-agent-bubbles="true"]) [data-worka-messages] [data-worka-reply-fold-body],
html[data-worka-mascot-stack] [data-worka-reply-fold-stacked] [data-worka-reply-fold-body] { display: block; }
[data-worka-reply-fold-toggle] {
  position: relative;
  display: inline-block;
  box-sizing: border-box;
  width: var(--ui-control-sm);
  height: var(--ui-touch);
  margin: 0;
  padding: 0;
  vertical-align: middle;
  border: 0;
  border-radius: var(--ui-radius-xs);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  cursor: pointer;
  user-select: none;
  -webkit-user-select: none;
  touch-action: manipulation;
  transition: color var(--ui-duration-fast) ease;
}
[data-worka-reply-fold-decoration] > [data-worka-reply-fold-toggle] {
  position: absolute;
  inset-block-start: 50%;
  inset-inline-end: calc(var(--ui-control-sm) / -2);
  z-index: 1;
  height: 100%;
  min-height: var(--ui-touch);
  translate: 0 -50%;
  pointer-events: auto;
}
[data-worka-reply-fold-toggle]:hover,
[data-worka-reply-fold-decoration]:has(> [data-worka-reply-fold-toggle]:hover) > [data-worka-reply-fold-rail] {
  color: var(--dsw-alias-label-primary);
}
[data-worka-reply-fold-toggle]:focus-visible {
  outline: var(--ui-ring-focus);
  outline-offset: -2px;
}
[data-worka-reply-fold-rail] {
  display: block;
  width: 100%;
  height: 100%;
  pointer-events: none;
}
html[data-worka-mascot-peek] [data-worka-reply-fold-toggle] {
  pointer-events: none;
}
@media (max-width: 768px), (pointer: coarse) {
  [data-worka-reply-fold-host] { padding-inline-end: var(--ui-touch); }
  html:has([data-worka-agent-bubbles="true"]) [data-worka-messages] [data-worka-reply-fold-host] { padding-inline-end: calc((var(--ui-touch) - var(--ui-control-sm)) / 2); }
  [data-worka-reply-fold-toggle] { width: var(--ui-touch); }
  [data-worka-reply-fold-decoration] > [data-worka-reply-fold-toggle] { inset-inline-end: calc(var(--ui-touch) / -2); }
}
@media (prefers-reduced-motion: reduce) {
  [data-worka-reply-fold-toggle] { transition: none; }
}
html[data-worka-canvas-motion] [data-worka-reply-fold-toggle] { transition: none; }
`;

function ensureReplyFoldStyles(): void {
  if (typeof document === 'undefined' || document.getElementById(REPLY_FOLD_STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = REPLY_FOLD_STYLE_ID;
  style.textContent = REPLY_FOLD_CSS;
  document.head.appendChild(style);
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function randomNonce(): string {
  try {
    return crypto.randomUUID().replace(/-/g, '').slice(0, 16);
  } catch {
    return Math.random().toString(36).slice(2, 14);
  }
}

interface ParsedFoldLink {
  readonly sessionId: string | undefined;
  readonly turn: number;
  readonly step?: number;
  readonly expanded: boolean;
  readonly hiddenBlocks: number;
  readonly streaming: boolean;
}

interface TextRunPlan {
  readonly indices: readonly number[];
  readonly lastNonEmptyIdx: number;
  readonly fullText: string;
  readonly brief: string;
  readonly expanded: string;
  readonly folded: boolean;
}

interface StepFoldPlan {
  readonly runs: readonly TextRunPlan[];
  readonly lastTextIdx: number;
  readonly hiddenBlocks: number;
  readonly streaming: boolean;
}

/**
 * Segment consecutive `text` blocks between non-text/image blocks so folding
 * never reorders text across image galleries or shifts gallery array indices.
 */
function planStepFold(stepData: Record<string, unknown>): StepFoldPlan | null {
  if (stepData.status === 'interrupted') return null;
  const finalNode = stepData.finalNode;
  if (isObject(finalNode) && finalNode.interrupted === true) return null;

  const blocks = stepData.blocks;
  if (!Array.isArray(blocks)) return null;

  const rawRuns: Array<{ indices: number[]; lastNonEmptyIdx: number; parts: string[] }> = [];
  let current: { indices: number[]; lastNonEmptyIdx: number; parts: string[] } | null = null;

  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    if (!isObject(block)) continue;
    if (block.kind === 'text' && typeof block.text === 'string') {
      current ??= { indices: [], lastNonEmptyIdx: -1, parts: [] };
      current.indices.push(i);
      if (block.text.trim()) {
        current.lastNonEmptyIdx = i;
        current.parts.push(block.text);
      }
    } else if (block.kind !== 'reasoning') {
      if (current && current.parts.length > 0) rawRuns.push(current);
      current = null;
    }
  }
  if (current && current.parts.length > 0) rawRuns.push(current);
  if (rawRuns.length === 0) return null;

  const streaming = stepData.status === 'running';

  let anyFolded = false;
  let hiddenBlocks = 0;
  const runs: TextRunPlan[] = rawRuns.map((run) => {
    const fullText = run.parts.join('\n\n');
    const res = foldReply(fullText);
    if (res) {
      anyFolded = true;
      hiddenBlocks += res.hiddenBlocks;
      return {
        indices: run.indices,
        lastNonEmptyIdx: run.lastNonEmptyIdx,
        fullText,
        brief: res.brief,
        expanded: res.expanded,
        folded: true,
      };
    }
    return {
      indices: run.indices,
      lastNonEmptyIdx: run.lastNonEmptyIdx,
      fullText,
      brief: fullText,
      expanded: fullText,
      folded: false,
    };
  });

  if (!anyFolded) return null;
  const lastTextIdx = runs.at(-1)!.lastNonEmptyIdx;
  return { runs, lastTextIdx, hiddenBlocks, streaming };
}

export class ReplyFoldProjection {
  private readonly nonce = randomNonce();
  private readonly expanded = new Set<string>();
  private readonly pendingTransitions = new Map<string, { wasExpanded: boolean; tx: ReplyFoldTransition | null; restoreFocus: boolean }>();
  private readonly listeners = new Set<() => void>();

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private keyOf(sessionId: string | undefined, turn: number, step?: number): string {
    return step !== undefined && step > 1 ? `${sessionId ?? ''}:${turn}:${step}` : `${sessionId ?? ''}:${turn}`;
  }

  isExpanded = (sessionId: string | undefined, turn: number, step?: number): boolean =>
    this.expanded.has(this.keyOf(sessionId, turn, step));

  stageTransition(sessionId: string | undefined, turn: number, wasExpanded: boolean, tx: ReplyFoldTransition | null, restoreFocus = false, step?: number): void {
    const key = this.keyOf(sessionId, turn, step);
    this.pendingTransitions.set(key, { wasExpanded, tx, restoreFocus });
  }

  consumeTransition(sessionId: string | undefined, turn: number, expanded: boolean, step?: number) {
    const key = this.keyOf(sessionId, turn, step);
    const pending = this.pendingTransitions.get(key);
    if (!pending || pending.wasExpanded === expanded) return null;
    this.pendingTransitions.delete(key);
    return pending;
  }

  toggle = (sessionId: string | undefined, turn: number, step?: number): void => {
    const key = this.keyOf(sessionId, turn, step);
    if (this.expanded.has(key)) {
      this.expanded.delete(key);
    } else {
      this.expanded.add(key);
      while (this.expanded.size > 256) {
        const oldest = this.expanded.values().next().value;
        if (oldest === undefined) break;
        this.expanded.delete(oldest);
      }
    }
    for (const listener of this.listeners) listener();
  };

  makeHref(
    sessionId: string | undefined,
    turn: number,
    expanded: boolean,
    hiddenBlocks: number,
    streaming: boolean,
    step?: number,
  ): string {
    const params = new URLSearchParams();
    params.set('e', expanded ? '1' : '0');
    if (sessionId) params.set('s', sessionId);
    if (step !== undefined && step > 1) params.set('st', String(step));
    if (hiddenBlocks > 0) params.set('h', String(hiddenBlocks));
    if (streaming) params.set('r', '1');
    return `${FOLD_ORIGIN}/${this.nonce}/${turn}?${params.toString()}`;
  }

  parseHref(href: string): ParsedFoldLink | null {
    if (!href.startsWith(`${FOLD_ORIGIN}/${this.nonce}/`)) return null;
    let url: URL;
    try { url = new URL(href); } catch { return null; }
    const parts = url.pathname.split('/').filter(Boolean);
    if (parts.length !== 2 || parts[0] !== this.nonce) return null;
    const turn = Number(parts[1]);
    if (!Number.isSafeInteger(turn)) return null;
    const expanded = url.searchParams.get('e') === '1';
    const sessionId = url.searchParams.get('s') ?? undefined;
    const rawStep = url.searchParams.get('st');
    const step = rawStep !== null && Number.isSafeInteger(Number(rawStep)) && Number(rawStep) > 1 ? Number(rawStep) : undefined;
    const hiddenBlocks = Math.max(0, Number(url.searchParams.get('h') ?? 0) || 0);
    const streaming = url.searchParams.get('r') === '1';
    return { sessionId, turn, ...(step !== undefined ? { step } : {}), expanded, hiddenBlocks, streaming };
  }

  viewNode = (node: ConversationViewNode, context: ConversationNodeContext): ConversationViewNode => {
    if (node.kind !== 'assistant-step' || !isObject(node.data)) return node;
    const chatNode = node as ChatConversationViewNode;
    if (chatNode.visibility === 'hidden' || chatNode.location.kind !== 'step') return node;
    const plan = planStepFold(node.data);
    if (!plan) return node;

    const turnNum = typeof node.data.turn === 'number' ? node.data.turn : chatNode.location.turn.turn;
    const stepNum = typeof node.data.step === 'number' ? node.data.step : chatNode.location.step.step;
    const expanded = this.isExpanded(context.sessionId, turnNum, stepNum);
    const href = this.makeHref(context.sessionId, turnNum, expanded, plan.hiddenBlocks, plan.streaming, stepNum);
    const blocks = node.data.blocks as readonly unknown[];

    // Preserve exact array length and indices so image galleries keep their React keys and never remount.
    const nextBlocks = blocks.slice();
    if (!expanded) {
      for (let r = 0; r < plan.runs.length; r++) {
        const run = plan.runs[r]!;
        const isLastRun = r === plan.runs.length - 1;
        if (!run.folded) {
          if (isLastRun) {
            const target = nextBlocks[run.lastNonEmptyIdx];
            if (isObject(target) && target.kind === 'text' && typeof target.text === 'string') {
              nextBlocks[run.lastNonEmptyIdx] = { ...target, text: appendFoldMarker(target.text, href) };
            }
          }
          continue;
        }
        const headIdx = run.indices[0]!;
        const headBlock = nextBlocks[headIdx];
        const text = isLastRun ? appendFoldMarker(run.brief, href) : run.brief;
        if (isObject(headBlock)) nextBlocks[headIdx] = { ...headBlock, kind: 'text', text };
        for (let k = 1; k < run.indices.length; k++) {
          nextBlocks[run.indices[k]!] = EMPTY_PLACEHOLDER_BLOCK;
        }
      }
    } else {
      for (let r = 0; r < plan.runs.length; r++) {
        const run = plan.runs[r]!;
        const isLastRun = r === plan.runs.length - 1;
        if (run.folded) {
          const headIdx = run.indices[0]!;
          const headBlock = nextBlocks[headIdx];
          const text = isLastRun ? appendFoldMarker(run.expanded, href) : run.expanded;
          if (isObject(headBlock)) nextBlocks[headIdx] = { ...headBlock, kind: 'text', text };
          for (let k = 1; k < run.indices.length; k++) {
            nextBlocks[run.indices[k]!] = EMPTY_PLACEHOLDER_BLOCK;
          }
        } else if (isLastRun) {
          const lastBlock = nextBlocks[run.lastNonEmptyIdx];
          if (isObject(lastBlock) && lastBlock.kind === 'text' && typeof lastBlock.text === 'string') {
            nextBlocks[run.lastNonEmptyIdx] = { ...lastBlock, text: appendFoldMarker(lastBlock.text, href) };
          }
        }
      }
    }
    return { ...node, data: { ...node.data, blocks: nextBlocks } } as ConversationViewNode;
  };

  renderMarkdownLink = (href: string): ReactNode | undefined => {
    const parsed = this.parseHref(href);
    if (!parsed) return undefined;
    return createElement(ReplyFoldInlineButton, { projection: this, ...parsed });
  };

  toDisplayProjection(): ConversationDisplayProjection {
    return {
      id: 'worka-reply-fold',
      viewNode: this.viewNode,
      subscribe: this.subscribe,
    };
  }

  dispose(): void {
    this.expanded.clear();
    this.pendingTransitions.clear();
    this.listeners.clear();
  }
}

function ReplyFoldInlineButton({
  projection,
  sessionId,
  turn,
  step,
  expanded,
  hiddenBlocks,
  streaming,
}: ParsedFoldLink & { projection: ReplyFoldProjection }) {
  ensureReplyFoldStyles();
  const copy = useNativeCopy();
  const owner = useId();
  const gradientId = `worka-reply-rail-${owner.replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const anchorRef = useRef<HTMLSpanElement | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const bodyRef = useRef<SVGPathElement | null>(null);
  const pathRef = useRef<SVGPathElement | null>(null);
  const [mount, setMount] = useState<{ host: HTMLElement | null; frame: HTMLDivElement | null }>();
  const host = mount?.host;
  const frame = mount?.frame;

  useLayoutEffect(() => {
    const anchor = anchorRef.current;
    if (!anchor) return;
    const slot = findTurnAssistantSlot(anchor, turn);
    const row = slot?.closest<HTMLElement>('[data-chat-flow-kind="assistant-step"]') ?? null;
    const decoration = row ? anchor.ownerDocument.createElement('div') : null;
    const addedId = slot && !slot.id ? `${gradientId}-content` : null;
    if (slot) {
      slot.setAttribute('data-worka-reply-fold-host', owner);
      if (addedId) slot.id = addedId;
    }
    if (row && decoration) {
      decoration.setAttribute('data-worka-reply-fold-decoration', owner);
      row.setAttribute('data-worka-reply-fold-row', owner);
      row.appendChild(decoration);
    }
    setMount({ host: slot, frame: decoration });
    return () => {
      decoration?.remove();
      if (row?.getAttribute('data-worka-reply-fold-row') === owner) row.removeAttribute('data-worka-reply-fold-row');
      if (slot?.getAttribute('data-worka-reply-fold-host') === owner) {
        slot.removeAttribute('data-worka-reply-fold-host');
        if (addedId && slot.id === addedId) slot.removeAttribute('id');
      }
    };
  }, [turn, owner, gradientId]);

  useLayoutEffect(() => {
    const anchor = anchorRef.current;
    const paragraph = anchor?.parentElement;
    // Code/table endings place the marker in its own paragraph. Remove only that
    // empty seat, never the paragraph containing real text, links, or media.
    if (!host || !anchor || paragraph?.tagName !== 'P'
      || paragraph.textContent?.trim()
      || [...paragraph.children].some(child => child !== anchor)) return;
    paragraph.setAttribute('data-worka-reply-fold-empty', owner);
    return () => {
      if (paragraph.getAttribute('data-worka-reply-fold-empty') === owner) paragraph.removeAttribute('data-worka-reply-fold-empty');
    };
  });

  // `expanded` arrives through the rebuilt Markdown href (`?e=0` / `?e=1`), so this
  // layout effect fires strictly AFTER UiConversation's microtask rebuild has
  // committed the new AssistantMarkdown DOM, before the browser paints.
  useLayoutEffect(() => {
    const button = buttonRef.current;
    const svg = svgRef.current;
    const body = bodyRef.current;
    const path = pathRef.current;
    // A new Markdown marker resolves its portal host in a preceding layout pass.
    // Do not consume the transaction until its actual button is mounted there.
    if (!mount || !button || !svg || !body || !path) return;
    const pending = projection.consumeTransition(sessionId, turn, expanded, step);
    const rail = attachReplyFoldRail({
      host: mount.host, frame: mount.frame, button, svg, body, path,
      initial: pending?.tx?.railProgress ?? Number(expanded),
    });
    if (pending?.tx) commitReplyFoldTransition(pending.tx, button, expanded, rail.draw);
    else if (!pending && host) resumeReplyFoldRail(host, rail.draw);
    const active = button.ownerDocument.activeElement;
    if (pending?.restoreFocus && (!active || active === button.ownerDocument.body || !active.isConnected)) {
      button.focus({ preventScroll: true });
    }
    return rail.dispose;
  }, [projection, sessionId, turn, step, expanded, mount]);

  const primary = expanded ? copy.replyCollapse : copy.replyExpand;
  const meta = expanded
    ? ''
    : streaming
      ? copy.replyStreaming
      : hiddenBlocks > 0
        ? copy.replyMoreBlocks.replace('{count}', String(hiddenBlocks))
        : '';
  const tooltip = meta ? `${primary} · ${meta}` : primary;

  const rail = (
    <svg ref={svgRef} data-worka-reply-fold-rail="" aria-hidden="true" focusable="false">
      <defs>
        <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
          {REPLY_FOLD_RAIL_STOPS.map(stop => <stop key={stop.offset} offset={stop.offset} stopColor="currentColor" stopOpacity={stop.opacity} />)}
        </linearGradient>
      </defs>
      <path ref={bodyRef} data-worka-reply-fold-body="" />
      <path ref={pathRef} fill={`url(#${gradientId})`} opacity={0.42} />
    </svg>
  );
  const control = (
    <button
      ref={buttonRef}
      type="button"
      data-worka-reply-fold-toggle=""
      data-expanded={expanded || undefined}
      aria-expanded={expanded}
      aria-controls={host?.id || undefined}
      aria-label={tooltip}
      title={tooltip}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        // UiConversation rebuilds in a microtask. A second activation of the old
        // marker must not overwrite the pending transaction with locked styles.
        if (projection.isExpanded(sessionId, turn, step) !== expanded) return;
        const tx = beginReplyFoldTransition(event.currentTarget, turn, expanded);
        projection.stageTransition(sessionId, turn, expanded, tx, event.currentTarget.ownerDocument.activeElement === event.currentTarget, step);
        projection.toggle(sessionId, turn, step);
      }}
    >
      {frame ? null : rail}
    </button>
  );
  return <>
    <span ref={anchorRef} data-worka-reply-fold-anchor="" aria-hidden="true" />
    {mount === undefined ? null : frame ? createPortal(<>{rail}{control}</>, frame) : control}
  </>;
}

export interface ReplyFoldRegistration {
  readonly projection: ReplyFoldProjection;
  readonly renderMarkdownLink: (href: string) => ReactNode | undefined;
  readonly dispose: () => void;
}

export function registerReplyFold(ctx: Context): ReplyFoldRegistration {
  const projection = new ReplyFoldProjection();
  const events = (ctx as Context & {
    uiConversation?: {
      events?: {
        registerDisplayProjection(value: ConversationDisplayProjection): () => void;
      };
    };
  }).uiConversation?.events;

  const stopProjection = events?.registerDisplayProjection(projection.toDisplayProjection());
  return {
    projection,
    renderMarkdownLink: projection.renderMarkdownLink,
    dispose() {
      stopProjection?.();
      projection.dispose();
    },
  };
}
