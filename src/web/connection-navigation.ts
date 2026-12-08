import type { NotificationSummary, RpcOutput } from './api';
import { SurfaceNavigationBlocked } from './surface-navigation';

/** A read belongs to a specific failed session occurrence, not every connection update. */
export function unreadConnectionFailureNotices(notifications: readonly NotificationSummary[], sessionId: string) {
  return notifications.filter(item => item.source === 'connection' && item.sourceStatus === 'failed'
    && item.target?.type === 'conversation' && item.target.id === sessionId
    && !item.readAt && !item.archivedAt && !item.clearedAt && !item.resolvedAt);
}

/** Use the current running session, retaining a failed native execution’s original session after a reset. */
function connectionActivitySession(activity: Pick<RpcOutput<'connection.events'>, 'items' | 'status' | 'sessionId' | 'failure'>) {
  if (activity.status === 'running') return activity.sessionId;
  if (activity.status === 'needs-input') return activity.items.find(item => item.status === 'waiting' && item.sessionId)?.sessionId;
  if (activity.status === 'failed' && !activity.failure?.pendingFailureKey) {
    return activity.items[0]?.status === 'failed' ? activity.items[0].sessionId : undefined;
  }
}

export async function openConnectionConversation(id: string, ports: {
  getActivity(id: string): Promise<RpcOutput<'connection.events'>>;
  prepare(id: string): Promise<{ sessionId: string }>;
  current(): boolean;
  openSession(id: string): Promise<void>;
  openDetails?(id: string): void | Promise<void>;
  acknowledge(id: string, failure: NonNullable<RpcOutput<'connection.events'>['failure']>): Promise<void>;
}): Promise<void> {
  const activity = await ports.getActivity(id);
  if (!ports.current()) throw new SurfaceNavigationBlocked();
  const existingSessionId = connectionActivitySession(activity);
  // Pre-session delivery failures have no failed turn in any conversation;
  // open the connection details panel so the blocked batch and error are visible.
  if (activity.status === 'failed' && !existingSessionId && ports.openDetails) {
    await ports.openDetails(id);
    return;
  }
  const sessionId = existingSessionId ?? (await ports.prepare(id)).sessionId;
  if (!ports.current()) throw new SurfaceNavigationBlocked();
  await ports.openSession(sessionId);
  if (!ports.current()) throw new SurfaceNavigationBlocked();
  // A read belongs to the captured occurrence, only after its conversation opens.
  if (activity.failure) await ports.acknowledge(id, activity.failure);
}
