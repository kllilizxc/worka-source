import type { FailureCard } from '../run-operations';
import { isHomeAuthoredNotificationKey, isLiveInputNotification, noticeEnded } from '../notification-semantics';
import type { NotificationSummary, SessionInteraction } from './api';

export function pendingInteractions(interactions: SessionInteraction[]) {
  return interactions.filter(item => interactionDestination(item) && (!item.status || item.status === 'pending'));
}

/** Presentation owner changes navigation, never the session whose native request receives an answer. */
export function interactionDestination(item: SessionInteraction): string | undefined {
  if (item.notificationOwner === 'none') return;
  return item.notificationOwner === 'home' ? item.notificationSessionId : item.sessionId;
}

export function inboxNotifications(notifications: NotificationSummary[], interactions: SessionInteraction[], includeLiveRequests = false) {
  const liveIds = new Set(pendingInteractions(interactions).map(item => `input:${item.id}`));
  const liveSessions = new Set(pendingInteractions(interactions).flatMap(item => [item.sessionId, interactionDestination(item)]));
  return notifications.filter(item => (includeLiveRequests || !liveIds.has(item.id)) && !(item.id.startsWith("delegation:") && item.kind === 'action' && liveSessions.has(item.sessionId ?? (item.target?.type === 'conversation' ? item.target.id : undefined))));
}

/** Show Home-authored actions, or just the live inputs when Home is off. */
export function activityCounts(interactions: SessionInteraction[], _failures: readonly FailureCard[], notifications: NotificationSummary[] = [], homeSessionId?: string, homeEnabled?: boolean) {
  const count = homeEnabled === false
    ? pendingInteractions(interactions).length + inboxNotifications(notifications, interactions).filter(item => isLiveInputNotification(item.id, item)).length
    : notifications.filter(item => isHomeAuthoredNotificationKey(item.id, homeSessionId) && item.kind === 'action' && !noticeEnded(item)).length;
  return { todo: count, badge: count };
}
