import { ui } from './ui-copy';
import type { NotificationSummary, RunSummary } from './api';
export interface NotificationNavigation {
  acknowledge(): Promise<void>;
  locateNote(id: string): Promise<void>;
  getRun(id: string): Promise<RunSummary>;
  getSession(id: string): Promise<unknown>;
  openRun(run: RunSummary): void;
  openSession(id: string, noteId?: string): void | Promise<void>;
  openNote(id: string, itemId?: string): void;
  openConnection(id: string): void | Promise<void>;
  copyPath(path: string): Promise<void>;
  openHref(href: string): void | Promise<void>;
  openInbox(): void;
  openSchedules(): void;
  getComment?(id: string): Promise<{ desktopId: string }>;
  openComment?(id: string, desktopId: string): Promise<void>;
}

/** A system click resolves the durable record only after selecting its source. */
export async function openSystemNotificationDestination(
  event: { notificationId: string; connectionId: string; desktopId?: string },
  ports: {
    currentConnectionId: string;
    remoteOwner: boolean;
    ownerConnectionId?: string;
    getNotification(id: string): Promise<NotificationSummary>;
    openNotification(item: NotificationSummary): Promise<unknown>;
    openSource(connectionId: string, notificationId: string, desktopId?: string): Promise<void>;
  },
): Promise<void> {
  const sameSource = ports.ownerConnectionId !== undefined
    ? ports.ownerConnectionId === event.connectionId
    : ports.currentConnectionId === event.connectionId && !ports.remoteOwner;
  if (sameSource) {
    await ports.openNotification(await ports.getNotification(event.notificationId));
    return;
  }
  await ports.openSource(event.connectionId, event.notificationId, event.desktopId);
}

/** Every entry point confirms its captured occurrence only after navigation succeeds. */
export async function openNotificationDestination(item: NotificationSummary, ports: NotificationNavigation): Promise<void> {
  await navigateNotificationDestination(item, ports);
  await ports.acknowledge();
}

async function navigateNotificationDestination(item: NotificationSummary, ports: NotificationNavigation): Promise<void> {
  if (item.href) return ports.openHref(item.href);
  const session = async (id: string, noteId?: string) => { await ports.getSession(id); await ports.openSession(id, noteId); };
  const note = async (id: string, itemId?: string) => { await ports.locateNote(id); ports.openNote(id, itemId); };
  const target = item.target;
  if (target?.type === 'file') return ports.copyPath(target.path ?? target.id);
  if (target?.type === 'connection') return ports.openConnection(target.id);
  if (target?.type === 'conversation') return session(target.id);
  if (target?.type === 'comment') {
    if (!ports.getComment || !ports.openComment) throw new Error(ui("无法打开批注"));
    const thread = await ports.getComment(target.id);
    return ports.openComment(target.id, thread.desktopId);
  }
  if (target?.type === 'note') return note(target.id, target.path);
  if (target?.type === 'execution') {
    const run = await ports.getRun(target.id);
    ports.openRun(run); return;
  }
  if (target?.type === 'schedule') {
    if (item.noteId) await ports.locateNote(item.noteId);
    return ports.openSchedules();
  }
  if (item.sessionId) return session(item.sessionId, item.noteId);
  if (item.noteId) return note(item.noteId);
  ports.openInbox();
}
