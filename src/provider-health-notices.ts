import type { CoreStore } from './core/store';
import { PROVIDER_HEALTH_PREFIX, type ProviderHealthState } from './provider-health';
import { isEnglish } from './generation-locale';
import { readWorkaLocale } from './worka-locale';
import { PROFILE_RECORD_KEY, userTimeZone } from './profile';

const safeWakeAt = (ts: number): number => Math.max(0, Math.min(Math.trunc(ts), Number.MAX_SAFE_INTEGER - 1));

/** Rebuildable projection: one durable occurrence for each provider outage. */
export class ProviderHealthNotices {
  private queue = Promise.resolve();
  private unsubscribe?: () => void;
  private inFlight = 0;
  private paused = false;
  private closed = false;
  private dirtyAll = false;
  private readonly dirtyKeys = new Set<string>();
  constructor(private readonly core: CoreStore, private readonly onError: (error: unknown) => void) {}

  async start(): Promise<void> {
    this.closed = false;
    this.unsubscribe = this.core.subscribe('records', event => {
      for (const change of event.changes) {
        if (change.key.startsWith(PROVIDER_HEALTH_PREFIX)) this.enqueue(change.key);
        else if (change.key === PROFILE_RECORD_KEY) this.refresh();
      }
    });
    this.refresh();
    await this.queue;
  }

  pause(): void {
    this.paused = true;
  }

  async parkSnapshot(): Promise<{ idle: boolean; nextWakeAt: number | null }> {
    const dirty = this.dirtyAll || this.dirtyKeys.size > 0;
    return {
      idle: this.inFlight === 0 && !dirty,
      nextWakeAt: dirty ? safeWakeAt(Date.now()) : null,
    };
  }

  resume(): void {
    if (!this.paused) return;
    this.paused = false;
    if (this.closed) {
      this.dirtyAll = false;
      this.dirtyKeys.clear();
      return;
    }
    const flushAll = this.dirtyAll;
    const keys = [...this.dirtyKeys];
    this.dirtyAll = false;
    this.dirtyKeys.clear();
    if (flushAll) this.refresh();
    for (const key of keys) this.enqueue(key);
  }

  private refresh(): void {
    if (this.closed) return;
    if (this.paused) {
      this.dirtyAll = true;
      return;
    }
    this.inFlight++;
    this.queue = this.queue.then(async () => {
      for await (const row of this.core.scanRecords<ProviderHealthState>('records', { prefix: PROVIDER_HEALTH_PREFIX })) {
        if (this.paused) { this.dirtyAll = true; return; }
        await this.sync(row.key);
      }
    }).catch(this.onError).finally(() => { this.inFlight--; });
  }

  private enqueue(key: string): void {
    if (this.closed) return;
    if (this.paused) {
      this.dirtyKeys.add(key);
      return;
    }
    this.inFlight++;
    this.queue = this.queue.then(async () => {
      if (this.paused) { this.dirtyKeys.add(key); return; }
      await this.sync(key);
    }).catch(this.onError).finally(() => { this.inFlight--; });
  }

  private async sync(key: string): Promise<void> {
    const health = (await this.core.readRecord<ProviderHealthState>('records', key))?.value;
    const noticeKey = `provider-unavailable:${key.slice(PROVIDER_HEALTH_PREFIX.length)}`;
    if (health?.openedAt !== undefined) {
      const locale = await readWorkaLocale(this.core), timeZone = await userTimeZone(this.core);
      const since = new Intl.DateTimeFormat(locale, { timeZone, dateStyle: 'medium', timeStyle: 'short' }).format(health.openedAt);
      const english = isEnglish(locale);
      await this.core.upsertNotification({ key: noticeKey, kind: 'info', occurrenceId: health.outageId,
        title: english ? 'Model provider unavailable' : '模型服务暂不可用',
        body: english ? `${health.provider} has been unavailable since ${since}. Worka will check for recovery periodically.` : `${health.provider} 自 ${since} 起暂不可用。Worka 会定期检查服务是否恢复。` });
    } else {
      const notice = await this.core.readRecord<{ occurrenceId?: string; clearedAt?: number }>('notifications', noticeKey);
      if (notice && !notice.value.clearedAt) await this.core.clearNotification(noticeKey, { occurrenceId: notice.value.occurrenceId });
    }
  }

  async close(): Promise<void> {
    await this.core.drainSubscriptions?.();
    this.closed = true;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    await this.queue;
  }
}
