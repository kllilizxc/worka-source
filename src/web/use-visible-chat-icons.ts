import { useEffect, useMemo, useReducer } from 'react';
import type { SessionSummary } from './api';
import { PAGE_RESUME_EVENT } from './page-resume';

const CHAT_ICON_IDLE_MS = 24 * 60 * 60_000;

function autoHideAt(session: SessionSummary, selectedId?: string): number | undefined {
  if (session.id === selectedId || !['idle', 'completed', 'stopped'].includes(session.status ?? '')
    || (session.lastReplyAt ?? 0) > (session.seenReplyAt ?? 0)) return undefined;
  const updatedAt = Date.parse(session.updatedAt ?? '');
  return Number.isFinite(updatedAt) ? updatedAt + CHAT_ICON_IDLE_MS : undefined;
}

/** Hide only placed, settled chat icons; retain their saved positions and history. */
export function useVisibleChatIcons(sessions: SessionSummary[], enabled: boolean, selectedId?: string) {
  const [clock, refresh] = useReducer((value: number) => value + 1, 0);
  const { visible, nextExpiry } = useMemo(() => {
    if (!enabled) return { visible: sessions, nextExpiry: undefined };
    const now = Date.now();
    let nextExpiry: number | undefined;
    const visible = sessions.filter(session => {
      const expiry = autoHideAt(session, selectedId);
      if (expiry === undefined) return true;
      if (expiry <= now) return false;
      nextExpiry = Math.min(nextExpiry ?? Infinity, expiry);
      return true;
    });
    return { visible, nextExpiry };
  }, [sessions, enabled, selectedId, clock]);

  useEffect(() => {
    if (nextExpiry === undefined) return;
    const timer = window.setTimeout(refresh, Math.min(2_147_483_647, Math.max(1, nextExpiry - Date.now())));
    return () => window.clearTimeout(timer);
  }, [nextExpiry, clock]);
  useEffect(() => {
    if (!enabled) return;
    window.addEventListener(PAGE_RESUME_EVENT, refresh);
    return () => window.removeEventListener(PAGE_RESUME_EVENT, refresh);
  }, [enabled]);
  return visible;
}
