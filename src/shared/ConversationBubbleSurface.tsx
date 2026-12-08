import type { CSSProperties, HTMLAttributes, ReactNode, Ref } from 'react';
import { ConversationIcon } from '../web/ConversationIcon';
import type { ConversationGlyph } from '../web/conversation-identity';
import conversationBubbleStyles from './conversation-bubble.css' with { type: 'text' };

export { conversationBubbleStyles };
export type ConversationBubbleState = 'idle' | 'running' | 'unread' | 'failed' | 'needs-input' | 'queued' | 'unknown';

/** One visual surface for canvas conversations and the Home activity dock.
 * Hosts own placement/navigation; identity, paper, state and reveal are shared. */
export function ConversationBubbleSurface({ sessionId, title, peekTitle, label = title, state, accent, gradient, paper,
  glyph, pictureTheme, icon, selected = false, href, openProps, remove, rootRef, className, style, ...props }: {
  sessionId: string; title: string; peekTitle?: string; label?: string; state: ConversationBubbleState; accent: string;
  gradient?: readonly [string, string]; paper?: string;
  glyph?: ConversationGlyph; pictureTheme?: string; icon?: ReactNode;
  selected?: boolean; href?: string; openProps?: HTMLAttributes<HTMLElement>; remove?: ReactNode;
  rootRef?: Ref<HTMLDivElement>;
} & Omit<HTMLAttributes<HTMLDivElement>, 'title' | 'children'>) {
  const Open = href ? 'a' : 'button';
  const signal = state === 'queued' || state === 'unknown' ? undefined : state;
  const peekEmpty = peekTitle === '';
  const hasSplitPeek = Boolean(peekTitle && peekTitle !== title && title.startsWith(peekTitle));
  return <div {...props} ref={rootRef} className={`conversation-bubble ${state}${className ? ` ${className}` : ''}`}
    data-session-id={sessionId} data-selected={selected || undefined} data-gradient={gradient ? '' : undefined}
    data-peek-empty={peekEmpty ? '' : undefined}
    style={{ ...style, '--c': accent, '--bubble-paper': paper,
      '--bubble-gradient-from': gradient?.[0], '--bubble-gradient-to': gradient?.[1] } as CSSProperties}>
    <Open {...openProps} href={href} type={href ? undefined : 'button'} className="conversation-bubble-open"
      aria-pressed={href ? undefined : selected} aria-label={label} title={label}>
      <span className="conversation-bubble-symbol" aria-hidden="true">
        {icon ? <>{icon}{signal && <i className="conversation-signal" />}</> :
          <ConversationIcon size={20} diameter={34} glyph={glyph} signal={signal} pictureTheme={pictureTheme} />}
      </span>
    </Open>
    <span className="conversation-bubble-copy" aria-hidden="true"><span className="conversation-bubble-copy-aperture">
      <span className="conversation-bubble-copy-inner"><strong>
        {hasSplitPeek ? <><span data-bubble-peek="">{peekTitle}</span><span data-bubble-detail="">{title.slice(peekTitle!.length)}</span></>
          : peekEmpty ? <span data-bubble-detail="">{title}</span> : title}
      </strong></span>
    </span></span>
    <span className="conversation-bubble-paper" aria-hidden="true" />
    <div className="conversation-bubble-wing"><div className="conversation-bubble-paper">{remove}</div></div>
  </div>;
}
