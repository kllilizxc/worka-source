import { Button } from '@realiz3r/worka-ui/components/ui/button';
import { useHostLocale } from './locales';
import { ui } from './ui-copy';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { MessageCircle, Plus } from 'lucide-react';
import type { SessionSummary } from './api';
import { recentSessions, SessionRow } from './recent-session-rows';
import { escapeLayer, useEscapeBack } from './use-escape-back';
import { COMPACT_LAUNCHER_QUERY } from './use-media-query';
import './mobile-session-launcher.css';

export function MobileSessionLauncher({ sessions, annotating, onAnnotate, onCreate, onOpenSession }: {
  sessions: SessionSummary[];
  annotating: boolean;
  onAnnotate: () => void;
  onCreate: () => void;
  onOpenSession: (session: SessionSummary) => void;
}) {
  useHostLocale();
  const [open, setOpen] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const media = window.matchMedia(COMPACT_LAUNCHER_QUERY);
    const close = () => { if (!media.matches) setOpen(false); };
    media.addEventListener('change', close);
    return () => media.removeEventListener('change', close);
  }, []);
  useEscapeBack(open, escapeLayer.panel, () => setOpen(false));
  useLayoutEffect(() => {
    if (open && listRef.current) listRef.current.scrollTop = listRef.current.scrollHeight;
  }, [open]);
  const conversations = recentSessions(sessions).reverse();
  return <div className="mobile-session-launcher">
    {open && <>
      <div className="mobile-session-dismiss" onClick={() => setOpen(false)} />
      <section id="mobile-session-actions" className="mobile-session-actions" aria-label={ui("操作与最近对话")}>
        <div ref={listRef} className="mobile-session-list overflow-auto" tabIndex={0} aria-label={ui("操作与最近对话")}>
          {conversations.map(session => <SessionRow key={session.id} session={session} onOpenSession={value => { setOpen(false); onOpenSession(value); }} />)}
          <Button variant="ghost" className="session-row mobile-session-annotate" aria-pressed={annotating} onClick={() => { setOpen(false); onAnnotate(); }}><MessageCircle size={16} strokeWidth={1.75} /><strong className="session-row-compact-title">{ui.rich("添加批注")}</strong></Button>
          <Button variant="ghost" className="session-row mobile-session-create" onClick={() => { setOpen(false); onCreate(); }}><strong className="session-row-compact-title">{ui.rich("开始新对话")}</strong></Button>
        </div>
      </section>
    </>}
    <Button className="mobile-session-toggle" aria-label={open ? ui("收起操作与最近对话") : ui("打开操作与最近对话")} aria-expanded={open} aria-controls={open ? 'mobile-session-actions' : undefined} onClick={() => setOpen(value => !value)}>
      <Plus size={24} className="mobile-session-icon" aria-hidden="true" />
    </Button>
  </div>;
}
