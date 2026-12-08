import { Button } from '@realiz3r/worka-ui/components/ui/button';
import { useHostLocale } from './locales';
import type { SessionSummary } from './api';
import { ui, uiLocale } from './ui-copy';
import { cleanSessionTitle } from './view-model';

export function recentSessions(sessions: SessionSummary[]) {
  return sessions.filter(session => session.hasMessages && !session.skillConnectionId && !session.parentId).sort((a, b) => (Date.parse(b.updatedAt ?? "") || 0) - (Date.parse(a.updatedAt ?? "") || 0));
}

export function SessionRow({ session, onOpenSession }: { session: SessionSummary; onOpenSession: (session: SessionSummary) => void }) {
  useHostLocale();
  const title = cleanSessionTitle(session.title) || ui("新对话");
  return <Button variant="ghost" className="session-row" onClick={() => onOpenSession(session)}><strong className="session-row-compact-title">{title}</strong></Button>;
}

/** Waiting on you and still running come first; the rest fall into calendar buckets. */
export function groupRecentSessions(sessions: SessionSummary[], now = new Date()) {
  const startOfDay = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const today = startOfDay(now);
  const day = 24 * 60 * 60 * 1000;
  const buckets: { key: string; label: string; sessions: SessionSummary[] }[] = [
    { key: 'waiting', label: ui("等你回复"), sessions: [] },
    { key: 'running', label: ui("进行中"), sessions: [] },
    { key: 'today', label: ui("今天"), sessions: [] },
    { key: 'yesterday', label: ui("昨天"), sessions: [] },
    { key: 'week', label: ui("本周"), sessions: [] },
    { key: 'earlier', label: ui("更早"), sessions: [] },
  ];
  for (const session of sessions) {
    const at = Date.parse(session.updatedAt ?? '') || 0;
    const key = session.status === 'needs-input' ? 'waiting' : session.status === 'running' ? 'running'
      : at >= today ? 'today' : at >= today - day ? 'yesterday' : at >= today - 6 * day ? 'week' : 'earlier';
    buckets.find(bucket => bucket.key === key)!.sessions.push(session);
  }
  return buckets.filter(bucket => bucket.sessions.length);
}

export function sessionTime(value?: string) {
  const date = new Date(value ?? '');
  if (!Number.isFinite(date.getTime())) return '';
  const now = new Date();
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  // Today and yesterday already have their own heading, so the row shows the clock time.
  if (date.toDateString() === now.toDateString() || date.toDateString() === yesterday.toDateString()) return date.toLocaleTimeString(uiLocale(), { hour: 'numeric', minute: '2-digit' });
  if (now.getTime() - date.getTime() < 6 * 24 * 60 * 60 * 1000) return date.toLocaleDateString(uiLocale(), { weekday: 'short' });
  return date.toLocaleDateString(uiLocale(), { month: 'numeric', day: 'numeric' });
}
