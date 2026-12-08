import { homeAuthoredNotificationOwner, isLiveInputNotification, plainSummary, shouldAlert } from './notification-semantics';
import { readHomeSettings } from './home-settings';
import { failureCopy } from './model-failure-message';
import { readWorkaLocale } from './worka-locale';
import type { SubprocessHandle, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess';
import { CoreStore } from './core/store';
import type { NotificationMetadata, NotificationRecord, RecordChange, SubscriptionEvent } from './core/types';
import type { OwnerPendingNotification } from './owner-desktop-contract';
import { randomUUID } from 'node:crypto';
import type { EventEmitter } from 'node:events';

export type SystemNotificationReader = Pick<CoreStore, 'getNote' | 'getSession' | 'listNotificationMetadataPage' | 'readRecord'>;

/** Bounded, redacted metadata for native owner/cloud notification polling. */
export async function pendingSystemNotifications(core: SystemNotificationReader, signal?: AbortSignal): Promise<OwnerPendingNotification[]> {
  signal?.throwIfAborted();
  const page = await core.listNotificationMetadataPage({ includeResolved: false, limit: 64 });
  signal?.throwIfAborted();
  const homeEnabled = (await readHomeSettings(core)).enabled;
  let redactedCopy: ReturnType<typeof failureCopy> | undefined;
  const items: OwnerPendingNotification[] = [];

  for (const snapshot of page.items) {
    if (items.length >= 20) break;
    const row: NotificationMetadata = snapshot.value;
    if (row.quietDelivery === true || !row.unread || row.resolved || !shouldAlert(undefined, row) || !row.occurrenceId) continue;

    let desktopId: string | undefined;
    let replySessionId: string | undefined;
    if (homeEnabled) {
      const homeOwner = await homeAuthoredNotificationOwner(core, row);
      if (!homeOwner) continue;
      desktopId = homeOwner.desktopId;
      replySessionId = homeOwner.sessionId;
    } else {
      if (!isLiveInputNotification(row.key, row)) continue;
      const sessionId = row.notificationSessionId ?? row.sourceSessionId;
      if (sessionId) desktopId = (await core.getSession(sessionId))?.value.desktopId;
      if (!desktopId && row.sourceNoteId) desktopId = (await core.getNote(row.sourceNoteId))?.value.desktopId;
    }

    let title: string;
    let body: string;
    if (row.key.startsWith('session-input:')) {
      redactedCopy ??= failureCopy(await readWorkaLocale(core).catch(() => 'zh-CN'));
      title = redactedCopy.taskInput;
      body = redactedCopy.answer;
    } else {
      title = (row.title?.trim() || 'Worka').slice(0, 200);
      body = ((row.summary ?? plainSummary(row.bodyPreview ?? '')).trim() || title).slice(0, 240);
    }

    items.push({
      id: row.key,
      occurrenceId: row.occurrenceId,
      ...(desktopId ? { desktopId } : {}),
      ...(replySessionId ? { replySessionId } : {}),
      title,
      body,
      ...(row.href ? { href: row.href } : {}),
      updatedAt: row.updatedAt,
    });
  }
  return items;
}

export interface DesktopNotificationNative {
  spawn(spec: SubprocessSpawnSpec, workspaceRoot: string): Promise<SubprocessHandle>;
}

export interface DesktopNotificationsOptions {
  readonly core: CoreStore;
  readonly native: DesktopNotificationNative;
  readonly workspaceRoot: string;
  readonly enabled?: boolean;
  readonly platform?: NodeJS.Platform;
  readonly log?: (message: string) => void;
  /** Electron owns clickable OS delivery; a Web host keeps its optional fallback. */
  readonly deliver?: (record: NotificationRecord) => void | Promise<void>;
  /** Suppress OS alerts while the user is actively viewing Home. */
  readonly isPresent?: (desktopId: string, sessionId: string) => boolean;
}

/** Older App shells do not consume this IPC message; retain their OS fallback. */
export function desktopNotificationDelivery(bridge: string | undefined, send?: (message: object, done: (error: Error | null) => void) => unknown,
  receiver: Pick<EventEmitter, 'on' | 'off'> = process, timeoutMs = 10_000): DesktopNotificationsOptions['deliver'] {
  if ((bridge !== '1' && bridge !== '2') || !send) return undefined;
  return record => new Promise<void>((done, reject) => {
    const deliveryId = randomUUID();
    const finish = (error?: Error) => { clearTimeout(timer); receiver.off('message', receive); error ? reject(error) : done(); };
    const receive = (message: any) => {
      if (message?.channel !== 'worka-desktop' || message.type !== 'notification-result' || message.deliveryId !== deliveryId) return;
      finish(message.error ? new Error(String(message.error)) : undefined);
    };
    const timer = setTimeout(() => finish(new Error('System notification delivery timed out')), timeoutMs);
    if (bridge === '2') receiver.on('message', receive);
    try {
      send({ channel: 'worka-desktop', type: 'notification', ...(bridge === '2' ? { deliveryId } : {}), notification: { id: record.key, title: record.title ?? 'Worka', content: record.summary ?? '', ...(record.href ? { href: record.href } : {}) } }, error => {
        if (error) finish(error); else if (bridge === '1') finish();
      });
    } catch (error) { finish(error instanceof Error ? error : new Error(String(error))); }
  });
}

const safeWakeAt = (ts: number): number => Math.max(0, Math.min(Math.trunc(ts), Number.MAX_SAFE_INTEGER - 1));

/**
 * Optional host delivery for durable notification records.
 *
 * The record remains the source of truth. This adapter only observes future
 * writes, so enabling it never replays the existing inbox.
 */
export class DesktopNotifications {
  private readonly core: CoreStore;
  private readonly native: DesktopNotificationNative;
  private readonly workspaceRoot: string;
  private readonly enabled: boolean;
  private readonly platform: NodeJS.Platform;
  private readonly log: (message: string) => void;
  private readonly nativeDelivery?: DesktopNotificationsOptions['deliver'];
  private readonly isPresent?: DesktopNotificationsOptions['isPresent'];
  private unsubscribe?: () => void;
  private unsupportedReported = false;
  private readonly inFlight = new Set<Promise<void>>();
  private paused = false;
  private queuedEvents: SubscriptionEvent<NotificationRecord>[] = [];

  constructor(options: DesktopNotificationsOptions) {
    this.core = options.core;
    this.native = options.native;
    this.workspaceRoot = options.workspaceRoot;
    this.enabled = options.enabled === true;
    this.platform = options.platform ?? process.platform;
    this.log = options.log ?? ((message) => console.error(message));
    this.nativeDelivery = options.deliver;
    this.isPresent = options.isPresent;
  }

  get supported(): boolean {
    return !!this.nativeDelivery || this.platform === 'darwin';
  }

  get active(): boolean {
    return this.unsubscribe !== undefined;
  }

  start(): void {
    if (!this.enabled || this.unsubscribe) return;
    if (!this.supported) {
      if (!this.unsupportedReported) {
        this.unsupportedReported = true;
        this.log(`桌面通知在 ${this.platform} 上暂不支持；应用内收件箱仍会保留通知。`);
      }
      return;
    }
    this.unsubscribe = this.core.subscribe(
      { table: 'notifications' },
      (event) => this.dispatchEvent(event as SubscriptionEvent<NotificationRecord>),
    );
  }

  private dispatchEvent(event: SubscriptionEvent<NotificationRecord>): Promise<void> {
    if (this.paused) {
      this.queuedEvents.push(event);
      return Promise.resolve();
    }
    const task = this.handle(event);
    this.inFlight.add(task);
    void task.then(() => this.inFlight.delete(task), () => this.inFlight.delete(task));
    return task;
  }

  pause(): void {
    this.paused = true;
  }

  async parkSnapshot(): Promise<{ idle: boolean; nextWakeAt: number | null }> {
    return {
      idle: this.inFlight.size === 0 && this.queuedEvents.length === 0,
      nextWakeAt: this.queuedEvents.length > 0 ? safeWakeAt(Date.now()) : null,
    };
  }

  resume(): void {
    if (!this.paused) return;
    this.paused = false;
    if (!this.unsubscribe) {
      this.queuedEvents.length = 0;
      return;
    }
    const events = this.queuedEvents.splice(0);
    for (const event of events) {
      void this.dispatchEvent(event);
    }
  }

  close(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.queuedEvents.length = 0;
  }

  private async handle(event: SubscriptionEvent<NotificationRecord>): Promise<void> {
    const changes = new Map<string, { previous?: NotificationRecord; current?: NotificationRecord }>();
    for (const change of event.changes as readonly RecordChange<NotificationRecord>[]) {
      const existing = changes.get(change.key);
      if (existing) {
        existing.current = change.current?.value;
      } else {
        changes.set(change.key, {
          previous: change.previous?.value,
          current: change.current?.value,
        });
      }
    }

    let settings: ReturnType<typeof readHomeSettings> | undefined;
    for (const { previous, current } of changes.values()) {
      if (!current || !shouldAlert(previous, current)) continue;
      try {
        if (isLiveInputNotification(current.key, current)) {
          if ((await (settings ??= readHomeSettings(this.core))).enabled) continue;
        } else {
          const homeOwner = await homeAuthoredNotificationOwner(this.core, current);
          if (!homeOwner || this.isPresent?.(homeOwner.desktopId, homeOwner.sessionId)) continue;
        }
        if (current.key.startsWith('session-input:')) {
          // Agent-provided descriptions may contain paths or credential hints.
          // Keep the original record ID, which the desktop uses on click.
          const copy = failureCopy(await readWorkaLocale(this.core).catch(() => 'zh-CN'));
          await this.deliver({ ...current, title: copy.taskInput, summary: copy.answer, body: copy.answer });
        } else {
          await this.deliver(current);
        }
      } catch (error) {
        this.log(`桌面通知发送失败：${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  private async deliver(record: NotificationRecord): Promise<void> {
    if (this.nativeDelivery) { await this.nativeDelivery(record); return; }
    const title = record.title?.trim() || '工作台更新';
    const body = record.summary || title;
    const script = `display notification ${appleScriptString(body)} with title ${appleScriptString(title)}\n`;
    const process = await this.native.spawn({
      argv: ['/usr/bin/osascript', '-'],
      cwd: this.workspaceRoot,
      stdio: {
        stdin: { data: script },
        stdout: { maxBytes: 4_096 },
        stderr: { maxBytes: 4_096 },
      },
      graceMs: 3_000,
    }, this.workspaceRoot);
    const outcome = await process.done;
    if (outcome.exitCode === 0) return;
    const stderr = process.collected.stderr?.readFrom(0).text.trim();
    throw new Error(stderr || `osascript 退出码 ${String(outcome.exitCode)}`);
  }
}

function appleScriptString(value: string): string {
  return `"${value
    .replaceAll('\\', '\\\\')
    .replaceAll('"', '\\"')
    .replaceAll('\r', '\\r')
    .replaceAll('\n', '\\n')
    .replaceAll('\0', '')}"`;
}
