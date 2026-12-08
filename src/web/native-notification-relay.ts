import { failureCopy } from '../model-failure-message';
import { isHomeAuthoredNotificationKey, isLiveInputNotification, noticeEnded, plainSummary } from '../notification-semantics';
import type { NotificationSummary } from './api';
import type { NativeNotificationPayload, NativeNotificationSeed } from './native-shell';

/** Tracks per-desktop notification occurrences so initial loads and foreground
 * reads seed deduplication silently, while background arrivals fire once. */
export class NativeNotificationRelay {
  private desktopKey?: string;
  private initialized = false;
  private readonly active = new Map<string, string>();

  sync(input: {
    connectionId: string;
    desktopId?: string;
    notifications?: readonly NotificationSummary[];
    homeEnabled: boolean;
    homeSessionId?: string;
    supportsReply?: boolean;
    hidden: boolean;
    locale?: string;
  }): { seed: NativeNotificationSeed[]; deliver: NativeNotificationPayload[]; clear: string[] } {
    const scope = `${input.connectionId}\n${input.desktopId ?? ''}`;
    if (this.desktopKey !== scope) {
      this.desktopKey = scope;
      this.initialized = false;
      this.active.clear();
    }
    if (!input.notifications) return { seed: [], deliver: [], clear: [] };

    const eligible = new Map<string, NotificationSummary>();
    for (const item of input.notifications) {
      if (!item.occurrenceId || item.readAt || noticeEnded(item)) continue;
      if (input.homeEnabled) {
        if (!isHomeAuthoredNotificationKey(item.id, input.homeSessionId)) continue;
      } else if (!isLiveInputNotification(item.id, item)) {
        continue;
      }
      eligible.set(item.id, item);
    }

    if (!this.initialized) {
      this.initialized = true;
      const seed: NativeNotificationSeed[] = [];
      for (const [id, item] of eligible) {
        this.active.set(id, item.occurrenceId!);
        seed.push({ id, occurrenceId: item.occurrenceId! });
      }
      return { seed, deliver: [], clear: [] };
    }

    const clear: string[] = [];
    for (const id of [...this.active.keys()]) {
      if (!eligible.has(id)) {
        this.active.delete(id);
        clear.push(id);
      }
    }

    const seed: NativeNotificationSeed[] = [];
    const deliver: NativeNotificationPayload[] = [];
    let redacted: ReturnType<typeof failureCopy> | undefined;

    for (const [id, item] of eligible) {
      const occurrenceId = item.occurrenceId!;
      if (this.active.get(id) === occurrenceId) continue;
      this.active.set(id, occurrenceId);
      if (!input.hidden) {
        seed.push({ id, occurrenceId });
        continue;
      }
      let title: string;
      let body: string;
      if (id.startsWith('session-input:')) {
        redacted ??= failureCopy(input.locale ?? 'zh-CN');
        title = redacted.taskInput;
        body = redacted.answer;
      } else {
        title = (item.title?.trim() || 'Worka').slice(0, 200);
        body = ((item.summary ?? plainSummary(item.body ?? '')).trim() || title).slice(0, 240);
      }
      deliver.push({
        id,
        occurrenceId,
        ...(input.desktopId ? { desktopId: input.desktopId } : {}),
        ...(input.supportsReply && input.homeEnabled && input.homeSessionId && input.desktopId
          ? {replySessionId: input.homeSessionId} : {}),
        title,
        body,
        ...(item.href ? { href: item.href } : {}),
      });
    }

    return { seed, deliver, clear };
  }
}
