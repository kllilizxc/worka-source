import { NotificationIcon, notificationAppearance } from './NotificationIcon';
import { NoteIcon } from '../../sdk/react/src/note-icon';
import { notificationSourceLabel } from './notification-source';
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { GitBranch, X } from 'lucide-react';
import { useHostLocale } from './locales';
import { ui } from './ui-copy';
import type { NotificationSummary, SessionSummary, NoteSummary, SkillConnectionSummary } from './api';
import { notificationEntriesForReading, notificationOccurrence, notificationSession, notificationStack, stackReceipt, type NotificationStackEntry } from './notification-stack';
import { NotificationStackMotion } from './notification-stack-motion';
import { HomeReminderArrivals } from './home-reminder-arrivals';

export const NotificationToasts = memo(function NotificationToasts({ notifications, sessions, notes, connections, readableSessionId, activeSessionId, homeSessionId, homeEnabled, onHomeReminder, baseline = 0, onOpen, onRead }: {
  notifications?: NotificationSummary[]; sessions?: SessionSummary[]; notes?: NoteSummary[]; connections?: SkillConnectionSummary[]; readableSessionId?: string; activeSessionId?: string;
  /** Kept at the workspace boundary: a fresh snapshot restores unread cards, rather than replaying arrivals. */
  baseline?: number; onInbox?: () => void;
  homeSessionId?: string;
  homeEnabled?: boolean;
  onHomeReminder?: (sessionId: string | undefined) => void;
  onOpen: (entry: NotificationStackEntry) => void | boolean | Promise<void | boolean>;
  onRead?: (entry: NotificationStackEntry) => Promise<void>;
}) {
  const locale = useHostLocale();
  const root = useRef<HTMLElement>(null), motion = useRef<NotificationStackMotion | null>(null);
  const [unlistedFailures, setUnlistedFailures] = useState<Set<string>>(() => new Set());
  const missingTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const activeSession = useRef(activeSessionId); activeSession.current = activeSessionId;
  useEffect(() => {
    const ids = new Set((sessions ?? []).map(session => session.id));
    const missing = new Map((notifications ?? []).filter(item => item.sourceStatus === 'failed'
      && notificationSession(item) && !ids.has(notificationSession(item)!)).map(item => [notificationOccurrence(item), notificationSession(item)!]));
    for (const [key, timer] of missingTimers.current) if (!missing.has(key)) { clearTimeout(timer); missingTimers.current.delete(key); }
    for (const [key, sessionId] of missing) if (!missingTimers.current.has(key) && !unlistedFailures.has(key)) {
      const check = () => {
        const chip = [...document.querySelectorAll<HTMLElement>('.conversation-bubble[data-session-id]')].find(element => element.dataset.sessionId === sessionId);
        if (chip && !chip.classList.contains('failed') || !chip && activeSession.current === sessionId) {
          missingTimers.current.set(key, setTimeout(check, 1000)); return;
        }
        missingTimers.current.delete(key);
        setUnlistedFailures(previous => new Set(previous).add(key));
      };
      missingTimers.current.set(key, setTimeout(check, 5000));
    }
    setUnlistedFailures(previous => {
      const next = new Set([...previous].filter(key => missing.has(key)));
      return next.size === previous.size ? previous : next;
    });
  }, [notifications, sessions, unlistedFailures]);
  useEffect(() => () => { for (const timer of missingTimers.current.values()) clearTimeout(timer); missingTimers.current.clear(); }, []);
  const entries = useMemo(() => notifications ? notificationStack(notifications, sessions, unlistedFailures, homeSessionId, homeEnabled) : [], [notifications, sessions, unlistedFailures, homeSessionId, homeEnabled, locale]);
  const homeArrivals = useRef(new HomeReminderArrivals());
  useEffect(() => {
    // Replies also live in the session projection. A late initial session read is history, not a fresh arrival.
    if (!notifications || homeSessionId && sessions === undefined) return;
    const occurrences = notificationEntriesForReading(entries, homeSessionId).flatMap(home => [...home.members.map(notificationOccurrence),
      ...(home.reply ? [JSON.stringify(['reply', home.reply.sessionId, home.reply.readThrough])] : [])]);
    const action = homeArrivals.current.update(homeSessionId, baseline, occurrences);
    if (action === 'remind') onHomeReminder?.(homeSessionId);
    else if (action === 'clear') onHomeReminder?.(undefined);
  }, [entries, notifications, sessions, homeSessionId, baseline, onHomeReminder]);
  const [consumed, setConsumed] = useState<Set<string>>(() => new Set());
  const pending = useRef(new Set<string>()), mounted = useRef(false);
  const observed = useRef({ sessionId: readableSessionId, receipts: new Set<string>() });
  if (observed.current.sessionId !== readableSessionId) observed.current = { sessionId: readableSessionId, receipts: new Set() };
  const latest = useRef({ entries, onOpen, onRead }); latest.current = { entries, onOpen, onRead };
  const acknowledge = async (entry: NotificationStackEntry, open: boolean) => {
    const receipt = stackReceipt(entry);
    if (pending.current.has(receipt)) return;
    pending.current.add(receipt);
    // Optimism is exact-occurrence scoped. A newer result must survive an older acknowledgement.
    setConsumed(previous => new Set(previous).add(receipt));
    try {
      if (open) {
        if (await latest.current.onOpen(entry) === false) throw new Error('Navigation not accepted');
      } else await latest.current.onRead?.(entry);
      if (open) motion.current?.close();
    } catch {
      // The mutation/navigation owner reports the error; keep the card available to retry.
      if (mounted.current) setConsumed(previous => { const next = new Set(previous); next.delete(receipt); return next; });
    } finally { pending.current.delete(receipt); }
  };
  const action = useRef(acknowledge); action.current = acknowledge;
  useLayoutEffect(() => {
    mounted.current = true;
    const controller = new NotificationStackMotion(root.current!, key => {
      const entry = latest.current.entries.find(entry => entry.id === key);
      if (entry) void action.current(entry, false);
    });
    motion.current = controller;
    return () => { mounted.current = false; controller.dispose(); motion.current = null; };
  }, []);
  // Discard consumed identities after the authoritative snapshot removes them.
  useEffect(() => {
    if (!notifications) return;
    const current = new Set(entries.map(stackReceipt));
    setConsumed(previous => {
      const next = new Set([...previous].filter(key => current.has(key) || pending.current.has(key)));
      return next.size === previous.size ? previous : next;
    });
  }, [entries, notifications]);
  useEffect(() => {
    if (!onRead || !readableSessionId || document.visibilityState === 'hidden') return;
    for (const entry of notificationEntriesForReading(entries, readableSessionId)) if (!consumed.has(stackReceipt(entry)) && !observed.current.receipts.has(stackReceipt(entry))) {
      observed.current.receipts.add(stackReceipt(entry));
      void action.current(entry, false);
    }
  }, [entries, readableSessionId, onRead, consumed]);
  const visible = homeEnabled !== false ? [] : entries.filter(entry => !consumed.has(stackReceipt(entry)) && (!entry.sessionId || entry.sessionId !== readableSessionId));
  useLayoutEffect(() => { motion.current?.sync(notifications !== undefined); }, [entries, consumed, readableSessionId, homeEnabled, notifications !== undefined]);
  return <aside className="notification-toasts" ref={root} aria-label={ui('新通知')}>
    <div className="notification-stack-viewport"><div className="notification-stack-items">
      {visible.map(entry => <div className="notification-stack-card" data-notice-key={entry.id} key={entry.id}>
        <NotificationToast item={entry.item} sessionTitle={entry.sessionTitle} sourceNote={notes?.find(note => note.id === (entry.item.noteId ?? (entry.item.target?.type === 'note' ? entry.item.target.id : undefined)))} sourceConnection={connections?.find(connection => connection.id === (entry.item.target?.type === 'connection' ? entry.item.target.id : sessions?.find(session => session.id === entry.sessionId)?.skillConnectionId))} isReply={entry.members.length === 0 || !!entry.reply}
          onDismiss={() => { void acknowledge(entry, false); }} onOpen={() => { void acknowledge(entry, true); }} />
      </div>)}
    </div></div>
    <span className="notification-stack-announcement" role="status" aria-live="polite">{visible.length ? ui('{p0} 条更新', { p0: visible.length }) : ''}</span>
  </aside>;
});

export function NotificationToast({ item, sessionTitle, sourceNote, sourceConnection, isReply, onDismiss, onOpen }: {
  item: NotificationSummary; sessionTitle?: string; sourceNote?: NoteSummary; sourceConnection?: SkillConnectionSummary; isReply?: boolean; onDismiss: () => void; onOpen: () => void;
}) {
  useHostLocale();
  const appearance = notificationAppearance(item);
  // A reply only names an otherwise plain update; a question or a task outcome says more.
  const label = isReply && appearance.tone === 'info' ? ui('有新回复') : appearance.label;
  // Connection failure titles contain the bound connection/object names, not the native prompt title.
  const title = item.source === 'connection' && (item.sourceStatus === 'failed' || item.sourceStatus === 'ambiguous')
    ? `${label} · ${item.title}` : sessionTitle ? `${label} · ${sessionTitle}` : isReply ? `${label} · ${ui('对话')}` : item.title;
  const summary = item.sourceStatus === 'failed'
    ? item.summary?.replace(/^(?:Failed|失败)\s*[:：]\s*/i, '') : item.summary;
  return <article className={`notification-toast notification-${appearance.tone}`}>
    <div className="notification-toast-face">
      <button className="notification-toast-open" onClick={onOpen}>
        <strong><NotificationIcon item={item} size={17} className="notification-toast-icon" /><span>{title}<span className="notification-toast-source">{item.source === 'connection' ? <GitBranch size={12} aria-hidden="true" /> : item.source === 'note' ? <NoteIcon icon={sourceNote?.icon} size={12} /> : null}{item.source === 'connection' ? sourceConnection?.name ?? notificationSourceLabel(item) : item.source === 'note' ? sourceNote?.title ?? notificationSourceLabel(item) : notificationSourceLabel(item)}</span></span></strong>
        {summary && <span className="notification-toast-summary">{summary}</span>}
      </button>
      <button className="icon-button notification-toast-close" aria-label={ui('关闭此提醒')} onClick={onDismiss}><X size={15} /></button>
    </div>
  </article>;
}
