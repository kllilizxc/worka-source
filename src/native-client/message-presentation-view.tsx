import {createElement, Fragment, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentType, type ReactNode} from 'react';
import {createPortal} from 'react-dom';
import type {Context} from '@deepseek-ai/cordis';
import type {ISessions, SessionEventSource} from '@deepseek-ai/dsh-api-session-controller/client';
import type {SessionId} from '@deepseek-ai/dsh-session/types';
import type {ChatFlowSlotProps, ChatNodeViewProps} from '@deepseek-ai/dsh-client-ui-chat/client';
import type {MarkdownLabels} from '@deepseek-ai/dsh-client-ui-primitives';
import type {PropsRuntime} from '@deepseek-ai/dsh-client-ui-slots';
import type {DisplayAdapterHost} from '../../vendor/dsh-renderer/src/client/display-adapters';
import {fromMarkdown} from 'mdast-util-from-markdown';
import type {Nodes} from 'mdast';
import {ConversationSkeleton} from '../shared/ConversationSkeleton';
import {registerSetupOutput} from './setup-output';
import {nativeMessagePresentation} from './message-presentation';
import {attentionMessageText} from '../home-attention-message';
import {homeMarkdownLinks} from '../home-markdown-links';
import {briefReply} from '../reply-fold';
import {nativeMessages, useNativeCopy} from './messages';
import { getLocale, selectMessages, subscribeLocale } from '@dsh-workbench/runtime/internal';
import { failureCopy, isSessionRebindFailure, modelFailureMessage } from '../model-failure-message';
import { workaMarker } from '../message-source';
import {HomeSessionLink, type CreatedNotes} from './created-notes';
import {HomeReplyAction, HomeReplyQuote, userReplyRequestId, type HomeMessageReplies} from './home-message-reply';
import {createHomeReplyJump} from './home-reply-reference';
import {buildAssistantPinPayload, buildNoticePinPayload, buildUserPinPayload, PinMessageAction, type NativePinHandler} from './pin-to-desktop';

declare const __workaNativeRequire: ((id: string) => unknown) | undefined;

const HOME_NOTICE_KIND = 'worka-home-notice';
const CONTINUATION_NOTICE_KIND = 'worka-continuation-notice';
declare module '@deepseek-ai/dsh-client-ui-chat/client' {
  interface ChatNodeDataMap {
    'worka-home-notice': { readonly seq: number; readonly time: number; readonly text: string };
    'worka-continuation-notice': { readonly seq: number; readonly time: number };
  }
}

type MarkdownLinkHook = (href: string, children: ReactNode, glyph: boolean) => ReactNode | undefined;
type NativeMarkdownComponent = ComponentType<{ text: string; labels: MarkdownLabels }>;

const DEFAULT_MARKDOWN_LABELS: MarkdownLabels = {
  code: {
    copyLabel: 'Copy',
    copiedLabel: 'Copied',
    toolbarLabels: { codeLabel: 'Code', wrapLabel: 'Wrap', unwrapLabel: 'Unwrap' },
  },
  footnotes: 'Footnotes',
};

function noticeMarkdownLabels(t: ChatNodeViewProps<typeof HOME_NOTICE_KIND>['t'] | undefined): MarkdownLabels {
  if (typeof t !== 'function') return DEFAULT_MARKDOWN_LABELS;
  return {
    code: {
      copyLabel: t('copy'),
      copiedLabel: t('copied'),
      toolbarLabels: {
        codeLabel: t('codeBlock.title'),
        wrapLabel: t('codeBlock.wrap'),
        unwrapLabel: t('codeBlock.unwrap'),
      },
    },
    footnotes: t('markdown.footnotes'),
  };
}

function resolveNativeMarkdownText(): NativeMarkdownComponent | undefined {
  try {
    const req = typeof __workaNativeRequire === 'function' ? __workaNativeRequire : undefined;
    const mod = req?.('@deepseek-ai/dsh-client-ui-primitives') as { MarkdownText?: unknown } | undefined;
    return typeof mod?.MarkdownText === 'function' ? mod.MarkdownText as NativeMarkdownComponent : undefined;
  } catch {
    return undefined;
  }
}

function safeNoticeHref(url: string): string | undefined {
  const trimmed = url.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('/') || trimmed.startsWith('#/')) return trimmed;
  try {
    const { protocol } = new URL(trimmed);
    return protocol === 'http:' || protocol === 'https:' || protocol === 'mailto:' ? trimmed : undefined;
  } catch {
    return undefined;
  }
}

function renderMdastNodes(nodes: readonly Nodes[], linkHook?: MarkdownLinkHook): ReactNode[] {
  return nodes.map((node, index) => renderMdastNode(node, index, linkHook));
}

function renderMdastNode(node: Nodes, key: number, linkHook?: MarkdownLinkHook): ReactNode {
  switch (node.type) {
    case 'text':
      return node.value;
    case 'paragraph':
      return <p key={key}>{renderMdastNodes(node.children, linkHook)}</p>;
    case 'strong':
      return <strong key={key}>{renderMdastNodes(node.children, linkHook)}</strong>;
    case 'emphasis':
      return <em key={key}>{renderMdastNodes(node.children, linkHook)}</em>;
    case 'inlineCode':
      return <code key={key}>{node.value}</code>;
    case 'code':
      return <pre key={key}><code>{node.value}</code></pre>;
    case 'list':
      return node.ordered
        ? <ol key={key} start={node.start ?? undefined}>{renderMdastNodes(node.children, linkHook)}</ol>
        : <ul key={key}>{renderMdastNodes(node.children, linkHook)}</ul>;
    case 'listItem': {
      const children = !node.spread && node.children.length === 1 && node.children[0]?.type === 'paragraph'
        ? renderMdastNodes(node.children[0].children, linkHook)
        : renderMdastNodes(node.children, linkHook);
      return <li key={key}>{children}</li>;
    }
    case 'blockquote':
      return <blockquote key={key}>{renderMdastNodes(node.children, linkHook)}</blockquote>;
    case 'heading':
      return createElement(`h${node.depth}`, { key }, renderMdastNodes(node.children, linkHook));
    case 'thematicBreak':
      return <hr key={key} />;
    case 'break':
      return <br key={key} />;
    case 'link': {
      const children = renderMdastNodes(node.children, linkHook);
      const href = safeNoticeHref(node.url);
      if (!href) return <Fragment key={key}>{children}</Fragment>;
      const objectLink = linkHook?.(href, children, true);
      return <Fragment key={key}>{objectLink ?? <a href={href}>{children}</a>}</Fragment>;
    }
    case 'image':
      return node.alt || '';
    default:
      if ('children' in node && Array.isArray(node.children)) return <Fragment key={key}>{renderMdastNodes(node.children, linkHook)}</Fragment>;
      return 'value' in node && typeof node.value === 'string' ? node.value : null;
  }
}

function renderFallbackMarkdown(text: string): ReactNode {
  const linkHook = typeof window === 'undefined'
    ? undefined
    : (window as typeof window & { __workaMarkdownLink?: MarkdownLinkHook }).__workaMarkdownLink;
  return renderMdastNodes(fromMarkdown(text).children, linkHook);
}

const INLINE_CONTAINERS = new Set(['DIV', 'UL', 'OL', 'LI', 'BLOCKQUOTE']);
const BLOCK_TAILS = new Set(['PRE', 'TABLE', 'HR', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6']);

function trailingInlineHost(root: HTMLElement): HTMLElement | null {
  let current: Element | null = root.querySelector('[data-worka-notice-markdown]') ?? root;
  while (current) {
    const last: Element | null = current.lastElementChild;
    if (!last) break;
    if (last.tagName === 'P') return last as HTMLElement;
    if (INLINE_CONTAINERS.has(last.tagName)) {
      current = last;
      continue;
    }
    break;
  }
  if (!current) return null;
  if (current.tagName === 'P') return current as HTMLElement;
  if (current.tagName === 'LI' && (!current.lastElementChild || !BLOCK_TAILS.has(current.lastElementChild.tagName))) {
    return current as HTMLElement;
  }
  return null;
}

function NoticeBody({ text, t, homeSessions, replyAction, notice }: {
  text: string;
  t?: ChatNodeViewProps<typeof HOME_NOTICE_KIND>['t'];
  homeSessions?: CreatedNotes;
  replyAction?: ReactNode;
  notice?: boolean;
}) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [inlineHost, setInlineHost] = useState<HTMLElement | null>(null);
  const labels = useMemo(() => noticeMarkdownLabels(t), [t]);
  const NativeMarkdown = resolveNativeMarkdownText();
  let documentHref: string | undefined;
  try { documentHref = homeSessions?.documentHref(); } catch { /* Cross-origin hosts fall back to authored destinations. */ }
  const formatted = useMemo(
    () => NativeMarkdown && documentHref ? homeMarkdownLinks(text, documentHref) : text,
    [NativeMarkdown, documentHref, text],
  );
  const fallback = useMemo(
    () => NativeMarkdown ? null : renderFallbackMarkdown(formatted),
    [NativeMarkdown, formatted],
  );
  useLayoutEffect(() => {
    if (!replyAction || !rootRef.current) {
      setInlineHost(null);
      return;
    }
    setInlineHost(trailingInlineHost(rootRef.current));
  }, [Boolean(replyAction), NativeMarkdown, formatted, labels]);
  return (
    <div ref={rootRef} data-worka-message-presentation="" {...(notice ? { 'data-worka-home-notice': '' } : {})}
      style={{ color: 'var(--dsw-alias-label-primary)', fontSize: 'var(--dsh-content-font-size,14px)', lineHeight: '1.6', padding: notice ? '8px 0' : undefined, overflowWrap: 'anywhere' }}>
      <div data-worka-notice-markdown="">
        {NativeMarkdown ? <NativeMarkdown text={formatted} labels={labels} /> : fallback}
      </div>
      {replyAction && (inlineHost ? createPortal(replyAction, inlineHost) : replyAction)}
    </div>
  );
}

function UserPinHost({ content, action }: { content: ReactNode; action: ReactNode }) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [actionRow, setActionRow] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const root = hostRef.current;
    if (!root) { setActionRow(null); return; }
    const locate = () => {
      const target = root.querySelector<HTMLElement>('[data-clock="start"]');
      setActionRow(current => current === target ? current : target);
    };
    locate();
    const observer = new MutationObserver(locate);
    observer.observe(root, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, []);
  return (
    <div ref={hostRef} data-worka-user-pin-host="">
      {content}
      {actionRow ? createPortal(action, actionRow) : <span data-worka-user-pin-fallback="">{action}</span>}
    </div>
  );
}

const noSubscription = () => () => {};
function useHome(homeSessions: CreatedNotes | undefined, sessionId: string | undefined) {
  return useSyncExternalStore(homeSessions?.subscribeHome ?? noSubscription,
    () => Boolean(sessionId && homeSessions?.isHome(sessionId)),
    () => Boolean(sessionId && homeSessions?.isHome(sessionId)));
}

export type InterruptedTurnResolution = 'current' | 'superseded' | 'auto-continued';

type InterruptedEventEntry = {
  readonly event: {
    readonly type: string;
    readonly seq: number;
    readonly data?: unknown;
  };
};

/** Classify an interrupted turn against later events so stale Continue controls and auto-resumed noise stay out of history. */
export function interruptedTurnResolution(
  entries: readonly InterruptedEventEntry[],
  turn: number | undefined,
  seq: number | undefined,
): InterruptedTurnResolution {
  let nextTurn: number | undefined;
  let inNextTurn = false;
  let hasLater = false;
  for (const { event } of entries) {
    const data = event.data && typeof event.data === 'object' ? event.data as Record<string, unknown> : undefined;
    const eventTurn = typeof data?.turn === 'number' ? data.turn : undefined;
    if (event.type === 'session/end-seed' && data?.inherited && (seq === undefined || event.seq > seq)) {
      hasLater = true;
      continue;
    }
    if (event.type === 'turn/start' && eventTurn !== undefined) {
      const isAfter = turn !== undefined ? eventTurn > turn : (seq !== undefined && event.seq > seq);
      if (isAfter) {
        hasLater = true;
        if (nextTurn === undefined) {
          nextTurn = eventTurn;
          inNextTurn = true;
        } else if (eventTurn !== nextTurn) {
          inNextTurn = false;
        }
      }
      continue;
    }
    if (event.type === 'turn/end' && nextTurn !== undefined && eventTurn === nextTurn) {
      inNextTurn = false;
      continue;
    }
    if (inNextTurn && event.type === 'user/message') {
      const marker = workaMarker(data?.source);
      if (marker?.startsWith('workbench/host-continue:')) return 'auto-continued';
    }
  }
  return hasLater ? 'superseded' : 'current';
}

function foldedTurnProcessCss(turn: number): string {
  const seat = `[data-chat-flow] [data-chat-turn="${turn}"]`;
  return `${seat}[data-step-process], ${seat}[data-chat-flow-kind="tool-call"], ${seat}[data-chat-flow-kind="assistant-step"][data-chat-group-part="reasoning"], ${seat}[data-chat-flow-kind="relay-codex-process"] { display: none !important; }`;
}

function useInterruptedResolution(
  source: SessionEventSource | undefined,
  turn: number | undefined,
  seq: number | undefined,
  enabled: boolean,
): InterruptedTurnResolution {
  const read = () => (!enabled || !source ? 'current' : interruptedTurnResolution(source.getSnapshot().entries, turn, seq));
  return useSyncExternalStore(
    callback => (enabled && source ? source.subscribe(callback) : () => {}),
    read,
    read,
  );
}

function SessionRecoveryNotice({ source, seq, locale, renderNotice, reconnect }: {
  source: SessionEventSource;
  seq: number;
  locale: string;
  renderNotice(message: string, action?: ReactNode): ReactNode;
  reconnect(isCurrent: () => boolean): void;
}) {
  const isCurrent = () => {
    const latest = source.getSnapshot().entries.findLast(({ event }) => event.type === 'turn/start'
      || event.type === 'turn/end' || (event.type === 'session/end-seed' && event.data.inherited));
    return latest?.event.seq === seq;
  };
  const current = useSyncExternalStore(callback => source.subscribe(callback), isCurrent, isCurrent);
  const copy = failureCopy(locale);
  if (!current) return renderNotice(copy.sessionExpired);
  return renderNotice(copy.sessionExpired, <button type="button" data-worka-turn-action="" onClick={event => {
    const button = event.currentTarget;
    const canReconnect = () => isCurrent() && !button.closest('[data-worka-history-readonly]');
    if (canReconnect()) reconnect(canReconnect);
  }}>{copy.sessionReconnect}</button>);
}

/** Keep DSH's ordinary renderer and its interactions for every other native source. */
export function registerMessagePresentation(ctx: Context, homeSessions?: CreatedNotes, replies?: HomeMessageReplies,
  prepareContinuation?: (sessionId: string, prompt: string) => void,
  reconnectSession?: (sessionId: SessionId, isCurrent: () => boolean) => void,
  onPinToDesktop?: NativePinHandler) {
  const disposeOutput = registerSetupOutput(ctx);
  const replyJump = replies ? createHomeReplyJump(replies.presentation, (ctx as Context & { sessions?: ISessions }).sessions) : undefined;
  const uiEvents = (ctx as Context & { uiConversation?: { events?: { register(def: unknown): () => void } } }).uiConversation?.events;
  const events = homeSessions ? uiEvents : undefined;
  const disposeContinuationEvent = uiEvents?.register({
    kind: CONTINUATION_NOTICE_KIND,
    target: 'chat',
    match(event: { type?: string; seq?: number; data?: { id?: unknown; source?: unknown } }) {
      if (event.type !== 'user/message') return null;
      const source = event.data?.source;
      if (!source || typeof source !== 'object' || !('kind' in source) || source.kind !== 'worka'
        || !('continuation' in source) || !source.continuation) return null;
      const continuation = source.continuation as { operationId?: unknown };
      const id = typeof continuation.operationId === 'string' && continuation.operationId
        ? continuation.operationId : String(event.data?.id ?? event.seq);
      return { id, role: 'start' as const };
    },
    start(_context: unknown, match: { event: { seq: number; time: number } }) {
      return { seq: match.event.seq, time: match.event.time };
    },
    update(context: { state?: { seq: number; time: number } }) { return context.state; },
    buildViewNode(context: { key: string; id: string; start?: { location: unknown }; matches: readonly { location: unknown }[]; state?: { seq: number; time: number } }) {
      if (!context.state) return null;
      return {
        key: context.key,
        kind: CONTINUATION_NOTICE_KIND,
        id: context.id,
        target: 'chat',
        anchorSeq: context.state.seq,
        location: context.start?.location ?? context.matches[0]?.location,
        visibility: 'visible' as const,
        data: context.state,
      };
    },
  });
  const disposeNoticeEvent = events?.register({
    kind: HOME_NOTICE_KIND,
    target: 'chat',
    match(event: { type?: string; seq?: number; surfaceOp?: string; data?: { id?: unknown; source?: unknown; content?: unknown } }) {
      if (event.type !== 'user/message' || (event.surfaceOp !== undefined && event.surfaceOp !== 'append')) return null;
      return attentionMessageText(event.data?.source, event.data?.content) !== undefined
        ? { id: String(event.data?.id ?? event.seq), role: 'start' as const }
        : null;
    },
    start(_context: unknown, match: { event: { seq: number; time: number; data: { source: unknown; content: unknown } } }) {
      const text = attentionMessageText(match.event.data.source, match.event.data.content);
      return text === undefined ? undefined : { seq: match.event.seq, time: match.event.time, text };
    },
    update(context: { state?: { seq: number; time: number; text: string } }) { return context.state; },
    buildViewNode(context: { key: string; id: string; start?: { location: unknown }; matches: readonly { location: unknown }[]; state?: { seq: number; time: number; text: string } }) {
      if (!context.state) return null;
      return {
        key: context.key,
        kind: HOME_NOTICE_KIND,
        id: context.id,
        target: 'chat',
        anchorSeq: context.state.seq,
        location: context.start?.location ?? context.matches[0]?.location,
        visibility: 'visible' as const,
        data: context.state,
      };
    },
  });
  const disposeSlots = ctx.slots.inject('conversation.chat.node', () => {
    const disposeContinuationSlot = ctx.slots.register({ name: 'conversation.chat.node', key: CONTINUATION_NOTICE_KIND, priority: -100, locale: 'chat' },
      (props: ChatNodeViewProps<typeof CONTINUATION_NOTICE_KIND>) => {
        const home = useHome(homeSessions, props.sessionId);
        const copy = useNativeCopy();
        if (home) return null;
        return (
          <div data-worka-message-presentation="" data-worka-continuation-notice=""
            style={{ color: 'var(--dsw-alias-label-secondary)', fontSize: 'var(--dsh-content-font-size-secondary,13px)', lineHeight: '1.5', padding: '6px 0' }}>
            {copy.switchCompleted}
          </div>
        );
      });
    const disposeNoticeSlot = homeSessions ? ctx.slots.register({ name: 'conversation.chat.node', key: HOME_NOTICE_KIND, priority: -100, locale: 'chat' },
      (props: ChatNodeViewProps<typeof HOME_NOTICE_KIND>) => {
        const cleaned = briefReply(props.node.data.text).trim();
        if (!cleaned) return null;
        const noticeActions = (replies || onPinToDesktop) && props.sessionId ? (
          <>
            {replies && <HomeReplyAction replies={replies} sessionId={props.sessionId} nodeKey={props.node.key} />}
            {onPinToDesktop && (
              <PinMessageAction
                onPin={onPinToDesktop}
                resolvePayload={button => {
                  const payload = buildNoticePinPayload(cleaned, props.node.id, button);
                  return payload ? { sessionId: props.sessionId!, payload } : undefined;
                }}
              />
            )}
          </>
        ) : undefined;
        return (
          <NoticeBody
            notice
            text={cleaned}
            t={props.t}
            homeSessions={homeSessions}
            replyAction={noticeActions}
          />
        );
      }) : () => {};
    const render = (kind:'context'|'turn-trigger') => {
      const View = (props:ChatNodeViewProps<'context'|'turn-trigger'>) => {
        const home = useHome(homeSessions, props.sessionId);
        const output=props.useTurnData('worka-setup-output');
        const copy=useNativeCopy();
        const source=props.node.data.source;
        if (source && typeof source === 'object' && 'kind' in source && source.kind === 'worka' && 'initialization' in source && source.initialization === true && 'form' in source && source.form === 'notice') {
          if (home) return null;
          const location=props.node.location;
          const turn=location.kind === 'turn' || location.kind === 'step' ? location.turn : undefined;
          return turn && turn.status !== 'closed' && !output?.ready ? <ConversationSkeleton label={copy.historyLoading} /> : null;
        }
        const display=nativeMessagePresentation(props.node.data.source,props.node.data.content);
        if(display !== undefined) {
          const attention=attentionMessageText(source,props.node.data.content)!==undefined;
          if (attention && disposeNoticeEvent) return null;
          if (attention) {
            const cleaned = briefReply(display).trim();
            return cleaned ? <NoticeBody text={cleaned} t={props.t} homeSessions={homeSessions} /> : null;
          }
          return <div data-worka-message-presentation="" style={{color:'var(--dsw-alias-label-secondary)',fontSize:'var(--dsh-content-font-size-secondary,13px)',lineHeight:'1.5',overflowWrap:'anywhere'}}>{display}</div>;
        }
        // Worker context and execution receipts belong to the retained trace.
        // Home's own answer carries the result and its note/session links.
        if (home) return null;
        const original=ctx.slots.entries('conversation.chat.node').find(entry=>entry.options.key===kind && entry.component!==View);
        const workaTrigger = kind === 'turn-trigger' && source && typeof source === 'object'
          && 'kind' in source && source.kind === 'worka';
        const content = !workaTrigger && original ? createElement(original.component as ComponentType<typeof props>,props) : null;
        const peer = source && typeof source === 'object' && 'kind' in source && source.kind === 'worka'
          && 'sessionMessage' in source && source.sessionMessage && typeof source.sessionMessage === 'object'
          && 'replyToRequestId' in source.sessionMessage && typeof source.sessionMessage.replyToRequestId === 'string'
          && 'sourceSessionId' in source.sessionMessage && typeof source.sessionMessage.sourceSessionId === 'string'
          ? source.sessionMessage.sourceSessionId : undefined;
        return peer && homeSessions ? <>{content}<HomeSessionLink state={homeSessions} sessionId={props.sessionId} targetSessionId={peer} /></> : content;
      };
      return ctx.slots.register({name:'conversation.chat.node',key:kind,priority:-100,locale:'chat'},View);
    };
    const process = () => {
      const View = (props: ChatNodeViewProps<'turn-process'>) => {
        const home = useHome(homeSessions, props.sessionId);
        const copy = useNativeCopy();
        const [interleavedOpen, setInterleavedOpen] = useState(false);
        const { location } = props.node;
        const turn = location.kind === 'turn' || location.kind === 'step' ? location.turn : undefined;
        const interrupted = turn?.status === 'closed' && turn.end?.data.reason.kind === 'interrupted';
        const sessionId = props.sessionId as SessionId | undefined;
        const eventSource = sessionId
          ? (ctx as Context & { sessions?: ISessions }).sessions?.binding(sessionId)?.eventSource
          : undefined;
        const interruptedState = useInterruptedResolution(eventSource, turn?.turn, turn?.end?.seq ?? props.node.anchorSeq, !home && interrupted);
        // Home's single typing indicator belongs after the entire native flow,
        // not in a historical turn-process seat before later replies.
        if (home) return null;
        if (interrupted && interruptedState === 'auto-continued' && turn !== undefined) {
          return <style>{foldedTurnProcessCss(turn.turn)}</style>;
        }
        const original = ctx.slots.entries('conversation.chat.node').find(entry => entry.options.key === 'turn-process' && entry.component !== View);
        if (!original) return null;
        const spec = props.turnProcess?.spec;
        const interleavedFoldable = turn?.status === 'closed'
          && turn.end?.data.reason.kind === 'completed'
          && props.turnProcess !== undefined
          && !props.turnProcess.hasContent
          && spec !== undefined
          && (spec.inlineReasoning || spec.toolCallCount > 0 || spec.subagentCount > 0 || spec.messageCount > 0);
        if (interleavedFoldable && props.turnProcess) {
          const turnProcess = {
            ...props.turnProcess,
            foldable: true,
            hasContent: true,
            open: interleavedOpen,
            setOpen: setInterleavedOpen,
          };
          return <>
            {!interleavedOpen && <style>{foldedTurnProcessCss(turn.turn)}</style>}
            {createElement(original.component as ComponentType<typeof props>, { ...props, turnProcess })}
          </>;
        }
        const interruptedText: typeof props.t = (key, ...args) => key === 'message.stopped'
          ? copy.interruptedProcess : props.t(key, ...args);
        return createElement(original.component as ComponentType<typeof props>, { ...props, t: interrupted ? interruptedText : props.t });
      };
      return ctx.slots.register({name:'conversation.chat.node',key:'turn-process',priority:-100,locale:'chat'},View);
    };
    const failure = (kind: 'turn-error' | 'model-retry') => {
      const View = (props: ChatNodeViewProps<typeof kind>) => {
        const locale = useSyncExternalStore(subscribeLocale, getLocale, getLocale);
        const home = useHome(homeSessions, props.sessionId);
        const isInterruptedError = props.node.kind === 'turn-error' && props.node.data.code === 'INTERRUPTED';
        const locatedTurn = props.node.location?.kind === 'turn' || props.node.location?.kind === 'step'
          ? props.node.location.turn.turn : undefined;
        const sessionId = props.sessionId as SessionId | undefined;
        const eventSource = sessionId
          ? (ctx as Context & { sessions?: ISessions }).sessions?.binding(sessionId)?.eventSource
          : undefined;
        const interruptedState = useInterruptedResolution(
          eventSource,
          locatedTurn,
          props.node.kind === 'turn-error' ? props.node.data.seq : props.node.anchorSeq,
          !home && isInterruptedError,
        );
        const renderFailure = (failure: { seq: number; code?: string; message: string },
          renderNotice: (message: string, action?: ReactNode) => ReactNode) => {
          const source = sessionId && reconnectSession && isSessionRebindFailure(failure)
            ? eventSource : undefined;
          if (source && sessionId && reconnectSession) return <SessionRecoveryNotice
            source={source} seq={failure.seq} locale={locale} renderNotice={renderNotice}
            reconnect={isCurrent => reconnectSession(sessionId, isCurrent)} />;
          return renderNotice(modelFailureMessage(failure, locale));
        };
        if (home) {
          if (props.node.kind !== 'turn-error' || props.node.data.code === 'INTERRUPTED') return null;
          return renderFailure(props.node.data, (message, action) =>
            <div data-worka-home-failure="" style={{color:'var(--dsw-alias-label-primary)',lineHeight:'1.5',overflowWrap:'anywhere'}}>
              {message}{action && <div>{action}</div>}
            </div>);
        }
        const original = ctx.slots.entries('conversation.chat.node').find(entry => entry.options.key === kind && entry.component !== View);
        if (!original) return null;
        if (props.node.kind === 'turn-error') {
          const data = props.node.data;
          if (data.code === 'INTERRUPTED') {
            if (interruptedState === 'auto-continued') return null;
            const copy = selectMessages(nativeMessages, locale);
            const t: typeof props.t = (key, ...args) => key === 'message.taskStopped' ? copy.interruptedTurn
              : key === 'message.failure.interrupted' ? copy.interruptedApprovals : props.t(key, ...args);
            const notice = createElement(original.component as ComponentType<typeof props>, { ...props, t });
            if (!sessionId || !prepareContinuation || interruptedState !== 'current') return notice;
            return <div data-worka-turn-action-row="">
              {notice}
              <button type="button" data-worka-turn-action="" data-worka-interrupted-action=""
                onClick={event => {
                  if (event.currentTarget.closest('[data-worka-history-readonly]')) return;
                  prepareContinuation(sessionId, copy.interruptedDraft);
                }}>
                {copy.interruptedContinue}
              </button>
            </div>;
          }
          if (data.code === 'ACCOUNT_SIGNED_OUT') return createElement(original.component as ComponentType<typeof props>, props);
          return renderFailure(data, (message, action) => {
            const node = { ...props.node, data: { ...data, code: undefined, message } };
            const notice = createElement(original.component as ComponentType<typeof props>, { ...props, node } as typeof props);
            return action ? <div data-worka-turn-action-row="">{notice}{action}</div> : notice;
          });
        }
        const current = props.node.data.current;
        const node = { ...props.node, data: { ...props.node.data, current: { ...current, failure: { message: modelFailureMessage(current.failure, locale) } } } };
        return createElement(original.component as ComponentType<typeof props>, { ...props, node } as typeof props);
      };
      return ctx.slots.register({name:'conversation.chat.node',key:kind,priority:-100,locale:'chat'},View);
    };
    const userMessage = (kind: 'user' | 'steering') => {
      if (!replies && !onPinToDesktop) return () => {};
      const View = (props: ChatNodeViewProps<typeof kind>) => {
        const original = ctx.slots.entries('conversation.chat.node').find(entry => entry.options.key === kind && entry.component !== View);
        const content = original ? createElement(original.component as ComponentType<typeof props>, props) : null;
        const rpcId = userReplyRequestId(props.node.data.source);
        const quote = useSyncExternalStore(
          replies?.presentation.replyQuotes.subscribe ?? noSubscription,
          () => replies?.presentation.replyQuotes.get(props.sessionId, rpcId),
          () => undefined,
        );
        const sessionId = props.sessionId;
        const pinnedContent = onPinToDesktop && sessionId && content ? (
          <UserPinHost
            content={content}
            action={(
              <PinMessageAction
                onPin={onPinToDesktop}
                resolvePayload={button => {
                  const payload = buildUserPinPayload(props.node.data.content, props.node.id, button);
                  return payload ? { sessionId, payload } : undefined;
                }}
              />
            )}
          />
        ) : content;
        if (!quote) return pinnedContent;
        return <div data-worka-user-reply-row=""><HomeReplyQuote quote={quote} onJump={doc => void replyJump?.jump(doc, props.sessionId, quote.replyContext)} />{pinnedContent}</div>;
      };
      return ctx.slots.register({name:'conversation.chat.node',key:kind,priority:-100,locale:'chat'},View);
    };
    const disposeError = failure('turn-error'), disposeRetry = failure('model-retry');
    const disposeUser = userMessage('user'), disposeSteering = userMessage('steering');
    const disposeContext=render('context'),disposeTrigger=render('turn-trigger'),disposeProcess=process();
    return ()=>{disposeContinuationSlot();disposeNoticeSlot();disposeUser();disposeSteering();disposeRetry();disposeError();disposeProcess();disposeTrigger();disposeContext();};
  });
  const slotHost = ctx.slots as typeof ctx.slots & Partial<DisplayAdapterHost>;
  const disposePendingReplyFlow = replies && typeof slotHost.decorate === 'function' ? ctx.slots.inject('conversation.chat.node', () =>
    slotHost.decorate!('conversation.chat.flow', (native: ComponentType<ChatFlowSlotProps>): ComponentType<ChatFlowSlotProps> =>
      function HomeReplyFlow(props: ChatFlowSlotProps) {
        const quotes = replies.presentation.replyQuotes;
        useSyncExternalStore(quotes.subscribe, quotes.getVersion, quotes.getVersion);
        const pendingRequestId = (item: ChatFlowSlotProps['pendingInputs'][number]) =>
          'requestId' in item ? item.requestId : userReplyRequestId(item.source);
        const resolved = props.pendingInputs.map(item => quotes.get(props.sessionId, pendingRequestId(item)));
        const hasQuotes = resolved.some(Boolean);
        const quietUseSession = useMemo(() => {
          let previous: unknown;
          let quiet: unknown;
          return ((select?: (state: never) => unknown) => props.useSession(state => {
            if (quiet === undefined || state !== previous) {
              previous = state;
              quiet = state && typeof state === 'object' && 'running' in state && state.running ? { ...state, running: false } : state;
            }
            return select ? select(quiet as never) : quiet;
          })) as ChatFlowSlotProps['useSession'];
        }, [props.useSession]);
        if (!hasQuotes) return createElement(native, props);
        if (props.entries.length === 0 && props.pendingInputs.length === 1) {
          const quote = resolved[0]!;
          return <div data-worka-user-reply-row=""><HomeReplyQuote quote={quote} onJump={doc => void replyJump?.jump(doc, props.sessionId, quote.replyContext)} />{createElement(native, props)}</div>;
        }
        return <>
          {createElement(native, { ...props, pendingInputs: [] })}
          {props.pendingInputs.map((item, index) => {
            const quote = resolved[index];
            const key = 'requestId' in item ? item.requestId : item.id;
            const row = createElement(native, { ...props, entries: [], pendingInputs: [item], useSession: quietUseSession });
            return quote
              ? <div key={key} data-worka-user-reply-row=""><HomeReplyQuote quote={quote} onJump={doc => void replyJump?.jump(doc, props.sessionId, quote.replyContext)} />{row}</div>
              : <Fragment key={key}>{row}</Fragment>;
          })}
        </>;
      })) : undefined;
  const disposeReply = replies && ctx.slots.inject('conversation.chat.assistant-actions', () => ctx.slots.register({
    name: 'conversation.chat.assistant-actions', id: 'worka-home-reply', locale: 'chat',
  }, ({ sessionId, messageId }: PropsRuntime<'conversation.chat.assistant-actions'>) => {
    const home = useHome(homeSessions, sessionId);
    return home && sessionId ? <HomeReplyAction replies={replies} sessionId={sessionId} messageId={messageId} /> : null;
  }));
  const disposePin = onPinToDesktop && ctx.slots.inject('conversation.chat.assistant-actions', () => ctx.slots.register({
    name: 'conversation.chat.assistant-actions', id: 'worka-pin-to-desktop', locale: 'chat',
  }, ({ sessionId, messageId }: PropsRuntime<'conversation.chat.assistant-actions'>) => {
    if (!sessionId || !messageId) return null;
    const sessions = (ctx as Context & { sessions?: ISessions }).sessions;
    return (
      <PinMessageAction
        onPin={onPinToDesktop}
        resolvePayload={button => {
          const payload = buildAssistantPinPayload(sessions, sessionId, messageId, button);
          return payload ? { sessionId, payload } : undefined;
        }}
      />
    );
  }));
  return () => { replyJump?.dispose(); disposePin?.(); disposeReply?.(); disposePendingReplyFlow?.(); disposeSlots(); disposeContinuationEvent?.(); disposeNoticeEvent?.(); disposeOutput(); };
}
