import { failureCopy } from '../model-failure-message';
import { mascotState } from '../owner-desktop-contract';
import { isHomeAuthoredNotificationKey, isLiveInputNotification, isSessionInputNotificationKey, noticeEnded, plainSummary } from '../notification-semantics';
import type { NotificationSummary, SessionSummary } from './api';
import { firstSentence } from './conversation-surface/agent-status';
import type { NativeMiniWindowSnapshot } from './native-shell';
import { ui } from './ui-copy';
import { cleanSessionTitle } from './view-model';

function trimBounded(value: string, maxUTF16: number): string {
  const cleaned = value.replace(/\0/g, '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return 'Worka';
  return cleaned.length > maxUTF16 ? `${cleaned.slice(0, maxUTF16 - 1).trimEnd()}…` : cleaned;
}

function safeInternalHref(href: string | undefined): string | undefined {
  if (!href || !href.startsWith('/') || href.startsWith('//') || href.length > 512) return undefined;
  if (/[\x00-\x1f\x7f]/.test(href)) return undefined;
  return href;
}

function sessionHref(session: SessionSummary, homeSessionId?: string): string {
  return session.id === homeSessionId ? '/' : `/~/session/${encodeURIComponent(session.id)}`;
}

function sessionHeadline(session: SessionSummary, homeSessionId?: string): string {
  if (session.id === homeSessionId) return 'Super Agent';
  return trimBounded(cleanSessionTitle(session.title) || ui('新对话'), 150);
}

function sortByFocusAndRecency(
  sessions: readonly SessionSummary[],
  activeSessionId?: string,
  homeSessionId?: string,
): SessionSummary[] {
  return [...sessions].sort((a, b) => {
    const aFocus = a.id === activeSessionId ? 2 : a.id === homeSessionId ? 1 : 0;
    const bFocus = b.id === activeSessionId ? 2 : b.id === homeSessionId ? 1 : 0;
    if (aFocus !== bFocus) return bFocus - aFocus;
    return (Date.parse(b.updatedAt ?? '') || 0) - (Date.parse(a.updatedAt ?? '') || 0);
  });
}

export function buildNativeMiniWindowSnapshot(input: {
  mascotWindow?: boolean;
  desktopId?: string;
  desktopName?: string;
  sessions?: readonly SessionSummary[];
  notifications?: readonly NotificationSummary[];
  activeSessionId?: string;
  homeSessionId?: string;
  homeEnabled?: boolean;
  visibleNoteCount: number;
  todoCount: number;
  online: boolean;
  locale?: string;
}): NativeMiniWindowSnapshot {
  if (input.mascotWindow) {
    const home = input.homeEnabled !== false && input.homeSessionId
      ? input.sessions?.find(session => session.id === input.homeSessionId && (!session.desktopId || session.desktopId === input.desktopId))
      : undefined;
    const mascot = mascotState(home);
    const waiting = home?.status === 'needs-input';
    return {
      ...(input.desktopId ? { desktopId: input.desktopId } : {}), mascot, headline: 'Super Agent',
      detail: mascot.reply ?? 'Super Agent', state: mascot.working ? 'working' : waiting ? 'needs-attention' : 'idle',
      runningCount: Number(mascot.working), todoCount: Number(waiting), online: input.online,
      ...(home ? {targetHref: '/~/session/' + encodeURIComponent(home.id)} : {}),
    };
  }
  const topSessions = (input.sessions ?? []).filter(session => !session.parentId);
  const runningSessions = sortByFocusAndRecency(
    topSessions.filter(session => session.status === 'running'),
    input.activeSessionId,
    input.homeSessionId,
  );
  const waitingSessions = sortByFocusAndRecency(
    topSessions.filter(session => session.status === 'needs-input'),
    input.activeSessionId,
    input.homeSessionId,
  );
  const runningCount = Math.min(999, runningSessions.length);
  const effectiveTodoCount = Math.min(999, Math.max(0, input.todoCount, waitingSessions.length));
  const desktopId = input.desktopId?.trim() || undefined;
  const desktopName = input.desktopName?.trim() ? trimBounded(input.desktopName, 100) : undefined;

  // 1. Conversation explicitly waiting on user input (redacted consistently with native notifications).
  if (waitingSessions.length > 0) {
    const target = waitingSessions[0]!;
    const redacted = failureCopy(input.locale ?? 'zh-CN');
    return {
      ...(desktopId ? { desktopId } : {}),
      ...(desktopName ? { desktopName } : {}),
      state: 'needs-attention',
      headline: sessionHeadline(target, input.homeSessionId),
      detail: trimBounded(redacted.answer, 300),
      runningCount,
      todoCount: effectiveTodoCount,
      online: input.online,
      targetHref: sessionHref(target, input.homeSessionId),
    };
  }

  // 2. Unread action notification awaiting user attention.
  const homeEnabled = input.homeEnabled !== false;
  const eligibleNotice = (input.notifications ?? []).find(item => {
    if (!item.occurrenceId || item.readAt || noticeEnded(item)) return false;
    if (isLiveInputNotification(item.id, item)) return true;
    return homeEnabled && item.kind === 'action' && isHomeAuthoredNotificationKey(item.id, input.homeSessionId);
  });
  if (eligibleNotice) {
    let headline: string;
    let detail: string;
    if (isSessionInputNotificationKey(eligibleNotice.id)) {
      const redacted = failureCopy(input.locale ?? 'zh-CN');
      headline = trimBounded(redacted.taskInput, 150);
      detail = trimBounded(redacted.answer, 300);
    } else {
      headline = trimBounded(eligibleNotice.title?.trim() || 'Worka', 150);
      const summaryText = (eligibleNotice.summary ?? plainSummary(eligibleNotice.body ?? '')).trim();
      detail = trimBounded(summaryText || headline, 300);
    }
    const targetHref = safeInternalHref(eligibleNotice.href);
    return {
      ...(desktopId ? { desktopId } : {}),
      ...(desktopName ? { desktopName } : {}),
      state: 'needs-attention',
      headline,
      detail,
      runningCount,
      todoCount: Math.min(999, Math.max(1, effectiveTodoCount)),
      online: input.online,
      ...(targetHref ? { targetHref } : {}),
      notificationId: eligibleNotice.id,
    };
  }

  // 3. Active running AI conversation(s).
  if (runningSessions.length > 0) {
    const primary = runningSessions[0]!;
    return {
      ...(desktopId ? { desktopId } : {}),
      ...(desktopName ? { desktopName } : {}),
      state: 'working',
      headline: sessionHeadline(primary, input.homeSessionId),
      detail: trimBounded(firstSentence(primary.preview, 140) ?? ui('正在思考与处理…'), 300),
      runningCount,
      todoCount: effectiveTodoCount,
      online: input.online,
      targetHref: sessionHref(primary, input.homeSessionId),
    };
  }

  // 4. Unread finished reply.
  const unreadSessions = sortByFocusAndRecency(
    topSessions.filter(session => (session.lastReplyAt ?? 0) > (session.seenReplyAt ?? 0)),
    input.activeSessionId,
    input.homeSessionId,
  );
  if (unreadSessions.length > 0) {
    const unread = unreadSessions[0]!;
    return {
      ...(desktopId ? { desktopId } : {}),
      ...(desktopName ? { desktopName } : {}),
      state: 'unread',
      headline: sessionHeadline(unread, input.homeSessionId),
      detail: trimBounded(firstSentence(unread.preview, 140) ?? ui('有新回复待查看'), 300),
      runningCount: 0,
      todoCount: effectiveTodoCount,
      online: input.online,
      targetHref: sessionHref(unread, input.homeSessionId),
    };
  }

  // 5. Idle desktop / focused conversation summary.
  const focused = input.activeSessionId
    ? topSessions.find(session => session.id === input.activeSessionId && session.hasMessages)
    : undefined;
  if (focused) {
    return {
      ...(desktopId ? { desktopId } : {}),
      ...(desktopName ? { desktopName } : {}),
      state: 'idle',
      headline: sessionHeadline(focused, input.homeSessionId),
      detail: trimBounded(firstSentence(focused.preview, 140) ?? ui('和 Worka 说点什么…'), 300),
      runningCount: 0,
      todoCount: effectiveTodoCount,
      online: input.online,
      targetHref: sessionHref(focused, input.homeSessionId),
    };
  }

  const chatCount = topSessions.filter(session => session.hasMessages && !session.skillConnectionId).length;
  const idleDetail = input.visibleNoteCount > 0 || chatCount > 0
    ? ui('{p0} 张便笺 · {p1} 个对话', { p0: input.visibleNoteCount, p1: chatCount })
    : ui('和 Worka 说点什么…');
  return {
    ...(desktopId ? { desktopId } : {}),
    ...(desktopName ? { desktopName } : {}),
    state: 'idle',
    headline: homeEnabled ? 'Super Agent' : trimBounded(desktopName ?? 'Worka', 150),
    detail: trimBounded(idleDetail, 300),
    runningCount: 0,
    todoCount: effectiveTodoCount,
    online: input.online,
    targetHref: '/',
  };
}

export class NativeMiniWindowRelay {
  private lastKey?: string;

  sync(snapshot: NativeMiniWindowSnapshot): NativeMiniWindowSnapshot | undefined {
    const key = JSON.stringify(snapshot);
    if (this.lastKey === key) return undefined;
    this.lastKey = key;
    return snapshot;
  }
}
