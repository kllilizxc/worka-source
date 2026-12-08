import type { CSSProperties } from 'react';
import { CalendarClock, LayoutTemplate, ListTodo, Wallet } from 'lucide-react';
import { STARTERS } from './conversation-start';
import { conversationAccent } from './conversation-identity';
import { ui } from './ui-copy';
import './conversation-starters.css';

const STARTER_ICONS = { split: Wallet, meeting: ListTodo, report: CalendarClock } as const;

type ConversationStartersProps = {
  hidden: boolean;
  style?: CSSProperties;
  onSelect: (text: string) => void;
  onPreview?: (text: string | undefined) => void;
  onOpenTemplates?: () => void;
};

/** The same editable requests on the empty desk and in an empty conversation. */
export function ConversationStarters({ hidden, style, onSelect, onPreview, onOpenTemplates }: ConversationStartersProps) {
  return <div className="native-conversation-starters" style={style} data-hidden={hidden || undefined} aria-hidden={hidden || undefined}>
    {STARTERS.map(({ id, label, accent, text }) => {
      const Icon = STARTER_ICONS[id];
      return <button key={id} type="button" title={text} tabIndex={hidden ? -1 : 0} style={{ '--starter-accent': conversationAccent(accent) } as CSSProperties}
        onPointerEnter={event => { if (event.pointerType === 'mouse') onPreview?.(text); }} onPointerLeave={() => onPreview?.(undefined)} onFocus={() => onPreview?.(text)} onBlur={() => onPreview?.(undefined)}
        onClick={() => { onPreview?.(undefined); onSelect(text); }}>
        <span className="native-conversation-starter-badge" aria-hidden="true"><Icon size={14} strokeWidth={1.9} /></span>{label}
      </button>;
    })}
    {onOpenTemplates && <button type="button" className="is-quiet" tabIndex={hidden ? -1 : 0} onClick={onOpenTemplates}><LayoutTemplate size={14} strokeWidth={1.75} aria-hidden="true" />{ui.rich("从模板开始")}</button>}
  </div>;
}
