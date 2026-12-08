import { useCallback, useMemo, useRef, useSyncExternalStore } from 'react';
import type { SessionSummary } from './api';
import { conversationBubbleView, type BubblePlacement, type ConversationBubbleView } from './ConversationBubble';
import { useHostLocale } from './locales';
import { retainRecordListIdentity } from './snapshot-identity';
import { useVisibleChatIcons } from './use-visible-chat-icons';
import { narrowDesktop } from './desktop/narrow-desktop';

/** Keep conversation policy on the live source; give the board only its visible presentation. */
export function useConversationBubbles(sessions: SessionSummary[], autoHide = false, selectedId?: string) {
  const visible = useVisibleChatIcons(sessions, autoHide, selectedId);
  const locale = useHostLocale();
  const narrow = useSyncExternalStore(narrowDesktop.subscribe, narrowDesktop.matches, narrowDesktop.matches);
  const source = useRef(sessions); source.current = sessions;
  const previousViews = useRef<ConversationBubbleView[]>([]);
  const previousPlacements = useRef<BubblePlacement[]>([]);
  const bubbles = useMemo(() => previousViews.current = retainRecordListIdentity(previousViews.current,
    visible.map(session => conversationBubbleView(session, session.id === selectedId))), [visible, selectedId, locale]);
  const placedBubbles = useMemo(() => previousPlacements.current = retainRecordListIdentity(previousPlacements.current,
    sessions.map(session => ({ id: session.id, canvasPosition: session.canvasPosition! }))), [sessions]);
  const recentBubbleId = useMemo(() => narrow ? [...visible]
    .sort((a, b) => (b.updatedAt ?? b.createdAt ?? '').localeCompare(a.updatedAt ?? a.createdAt ?? ''))[0]?.id : undefined, [visible, narrow]);
  const getBubbleActivityTime = useCallback((id: string) => {
    const session = source.current.find(session => session.id === id);
    return session?.updatedAt ?? session?.createdAt;
  }, []);
  return { bubbles, placedBubbles, recentBubbleId, getBubbleActivityTime };
}
