import { ExecutionAdmission } from '../execution/serial-lanes';
import type { AccessRepository } from './authority';
import * as s from '../rpc/schema';

const keySchema = s.refine(s.text, value => /^[a-f0-9]{16}\.[a-f0-9]{32}$/.test(value), 'Invalid relay credential');
const recordSchema = s.object({version:s.literal(1), origin:s.text, key:keySchema});

export class RelayEnrollmentError extends Error {
  constructor(readonly code: 'unavailable' | 'rate-limited' | 'invalid-state' | 'enrollment-required', readonly retryAt?: number) {
    super(code === 'rate-limited' ? '连接服务暂时限制新设备，请稍后重试' : code === 'invalid-state'
      ? '连接凭证存储异常，未重置已有身份' : code === 'enrollment-required'
      ? '尚无连接凭证，请先启用远程连接' : '暂时无法连接服务，请稍后重试');
  }
}

/** Server-issued transport identity. Never expose this object to note code or RPC.
 * The repository is private host storage; unlike visitor tokens, this key must
 * be recoverable to authenticate the managed tunnel process after a restart. */
export class RelayEnrollment {
  private readonly admission = new ExecutionAdmission('连接服务已关闭');
  private readonly shutdown = new AbortController();
  private pending?: string;
  private retryAt = 0;
  readonly origin: string;
  constructor(origin: string, private readonly repository: AccessRepository,
    private readonly request: typeof fetch = fetch, private readonly now = Date.now) {
    const url = new URL(origin);
    if (url.protocol !== 'https:' || url.origin !== origin || url.username || url.password)
      throw new Error('Relay enrollment requires an HTTPS origin');
    this.origin = origin;
  }

  get(signal?: AbortSignal, options: {allowIssue?:boolean} = {}): Promise<string> {
    return this.admission.enqueue('identity', async () => {
      signal?.throwIfAborted();
      const key = await this.read();
      signal?.throwIfAborted();
      if(key)return key;
      if(options.allowIssue===false)throw new RelayEnrollmentError('enrollment-required');
      return this.issue(signal);
    });
  }

  /** Called only after an explicit registration rejection, at most once in a
   * connection attempt. Concurrent failures for the same old key share renewal. */
  replaceRejected(rejected: string, signal?: AbortSignal): Promise<string> {
    return this.admission.enqueue('identity', async () => {
      const current = await this.read();
      signal?.throwIfAborted();
      if (current && current !== rejected) return current;
      return this.issue(signal);
    });
  }

  async close(): Promise<void> {
    this.admission.close();
    this.shutdown.abort();
    await this.admission.drain();
    this.pending = undefined;
  }

  private async read(): Promise<string | undefined> {
    const stored = await this.repository.read();
    if (stored === undefined) return undefined;
    try {
      const record = recordSchema.parse(stored);
      if (record.origin !== this.origin) throw new Error('origin mismatch');
      return record.key;
    } catch { throw new RelayEnrollmentError('invalid-state'); }
  }

  private async issue(callerSignal?: AbortSignal): Promise<string> {
    this.shutdown.signal.throwIfAborted();
    if (!this.pending) {
      if (this.now() < this.retryAt) throw new RelayEnrollmentError('rate-limited', this.retryAt);
      const signal = AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(15_000), ...(callerSignal ? [callerSignal] : [])]);
      try {
        const response = await this.request(`${this.origin}/issue`, {
          method:'POST', redirect:'error', credentials:'omit', cache:'no-store', signal,
          headers:{accept:'application/json'},
        });
        if (response.status === 429) {
          const retry = response.headers.get('retry-after') ?? '';
          const deadline = /^\d+$/.test(retry) ? this.now() + Number(retry)*1000 : Date.parse(retry);
          this.retryAt = Math.max(this.now()+1000, Number.isFinite(deadline) ? deadline : this.now()+60_000);
          await response.body?.cancel();
          throw new RelayEnrollmentError('rate-limited', this.retryAt);
        }
        if (!response.ok) { await response.body?.cancel(); throw new RelayEnrollmentError('unavailable'); }
        const reader = response.body?.getReader();
        if (!reader) throw new RelayEnrollmentError('unavailable');
        const cancel = () => { void reader.cancel().catch(() => {}); };
        signal.addEventListener('abort', cancel, {once:true});
        try {
          const chunks: Uint8Array[] = [];
          let size = 0;
          signal.throwIfAborted();
          while (true) {
            const next = await reader.read();
            signal.throwIfAborted();
            if (next.done) break;
            size += next.value.byteLength;
            if (size > 4096) { await reader.cancel(); throw new RelayEnrollmentError('unavailable'); }
            chunks.push(next.value);
          }
          const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          this.pending = s.object({key:keySchema}).parse(value).key;
        } finally { signal.removeEventListener('abort', cancel); reader.releaseLock(); }
      } catch (error) {
        if (error instanceof RelayEnrollmentError) throw error;
        throw new RelayEnrollmentError('unavailable');
      }
    }
    this.shutdown.signal.throwIfAborted();
    callerSignal?.throwIfAborted();
    const key = this.pending;
    // Do not return a credential until its persistence succeeds. Keep an issued
    // but unsaved key in memory so a disk retry does not consume another grant.
    await this.repository.update(() => ({version:1,origin:this.origin,key}));
    this.pending = undefined;
    return key;
  }
}
