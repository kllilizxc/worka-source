import { RemoteAccessError } from '../../sdk/remote-access/src';
import { WORKA_CLOUD_PORTAL, type WorkaSource } from '../worka-source-contract';
import type { RemoteAccessAuthority } from './authority';
import type { RemoteConnection } from './connection';
import { relayAddress } from './configuration';

/** A cloud workspace serves its browsers through the same edge and relay as a
 * Mac. Only admission differs: the account service redeems the portal's entry
 * ticket and renews each browser's short window; the workspace never sees the
 * account login itself. */
export interface CloudAccessConfig {
  /** The account service's lifecycle API, reached with this allocation's token. */
  lifecycleOrigin: string;
  token: string;
  workspaceId: string;
  allocationId: string;
  /** Entry tickets are posted from this origin only. */
  portalOrigin: string;
  relayOrigin: string;
}

const RENEW_MS = 60_000;
const BATCH = 64;
const LIFECYCLE_TOKEN = /^wl1\.([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\.([a-f0-9-]{36})\.[a-f0-9]{64}$/;

function origin(value: string | undefined, local = false): string | undefined {
  if (!value) return undefined;
  const url = new URL(value);
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (url.origin !== value || url.username || url.password || !(url.protocol === 'https:' || local && url.protocol === 'http:' && (loopback || url.hostname.endsWith('.localhost'))))
    throw new Error('Invalid cloud access origin');
  return url.origin;
}

/** Public source metadata for a managed cloud workspace (both edge and gateway modes). */
export function cloudWorkspaceSourceFromEnvironment(env: NodeJS.ProcessEnv = process.env): WorkaSource | undefined {
  const token = env.WORKA_CLOUD_LIFECYCLE_TOKEN ?? '', allocationId = env.WORKA_CLOUD_ALLOCATION_ID ?? '';
  const match = LIFECYCLE_TOKEN.exec(token);
  if (!match || match[2] !== allocationId) return undefined;
  const workspaceId = match[1]!;
  let portalOrigin: string | undefined;
  try { portalOrigin = origin(env.WORKA_CLOUD_PORTAL_ORIGIN, true); } catch { portalOrigin = undefined; }
  const includeEntry = !portalOrigin || portalOrigin === WORKA_CLOUD_PORTAL;
  return {
    version: 1,
    id: `cloud-${workspaceId}`,
    name: '云端',
    kind: 'cloud',
    ...(includeEntry ? { cloudEntryUrl: `${WORKA_CLOUD_PORTAL}/enter?workspace=${workspaceId}` } : {}),
  };
}

/** Read only from the managed cloud runtime's environment, never from a user setting. */
export function cloudAccessFromEnvironment(env: NodeJS.ProcessEnv = process.env): CloudAccessConfig | undefined {
  if (env.WORKA_CLOUD_EDGE !== '1') return undefined;
  const token = env.WORKA_CLOUD_LIFECYCLE_TOKEN ?? '', allocationId = env.WORKA_CLOUD_ALLOCATION_ID ?? '';
  const match = LIFECYCLE_TOKEN.exec(token);
  if (!match || match[2] !== allocationId)
    throw new Error('Cloud access requires this allocation\'s lifecycle credential');
  const lifecycleOrigin = origin(env.WORKA_CLOUD_LIFECYCLE_ORIGIN, true), portalOrigin = origin(env.WORKA_CLOUD_PORTAL_ORIGIN, true);
  const relayOrigin = relayAddress(env.WORKA_RELAY_ORIGIN ?? '');
  if (!lifecycleOrigin || !portalOrigin || !relayOrigin) throw new Error('Incomplete cloud access configuration');
  return { lifecycleOrigin, token, workspaceId: match[1]!, allocationId, portalOrigin, relayOrigin };
}

export class CloudAccessClient {
  constructor(private readonly config: CloudAccessConfig, private readonly request: typeof fetch = fetch) {}
  private async post(method: string, body: unknown, signal?: AbortSignal): Promise<unknown> {
    const response = await this.request(`${this.config.lifecycleOrigin}/worka/lifecycle/${method}`, {
      method: 'POST', redirect: 'error', cache: 'no-store',
      signal: AbortSignal.any([AbortSignal.timeout(15_000), ...(signal ? [signal] : [])]),
      headers: { authorization: `Bearer ${this.config.token}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const text = await response.text();
    if (text.length > 64 * 1024) throw new RemoteAccessError('unavailable', '云端账号服务暂不可用');
    if (response.status === 401 || response.status === 403) throw new RemoteAccessError('unauthorized', '云端入口已失效，请从账号页面重新打开');
    if (!response.ok) throw new RemoteAccessError('unavailable', '云端账号服务暂不可用');
    return JSON.parse(text);
  }
  /** Redeem a one-use portal ticket. The account token stays with the account
   * service; the workspace keeps only its digest to renew it. */
  async redeem(ticket: string, signal?: AbortSignal): Promise<{ access: string; expiresAt: number }> {
    if (!/^[A-Za-z0-9_-]{43}$/.test(ticket)) throw new RemoteAccessError('unauthorized', '云端入口已失效，请从账号页面重新打开');
    const result = await this.post('access/redeem', { ticket }, signal) as { access?: unknown; expiresAt?: unknown };
    if (typeof result?.access !== 'string' || !/^[a-f0-9]{64}$/.test(result.access) || !Number.isSafeInteger(result.expiresAt))
      throw new RemoteAccessError('unavailable', '云端账号服务暂不可用');
    return { access: result.access, expiresAt: result.expiresAt as number };
  }
  /** New windows per access session: a number, or null once the account ended it. */
  async renew(access: string[], signal?: AbortSignal): Promise<Map<string, number | null>> {
    const result = await this.post('access/renew', { access }, signal) as { windows?: Record<string, unknown> };
    const windows = new Map<string, number | null>();
    for (const key of access) {
      const value = result?.windows?.[key];
      if (value === null || Number.isSafeInteger(value)) windows.set(key, value as number | null);
    }
    return windows;
  }
  async publish(edgeOrigin: string, signal?: AbortSignal): Promise<void> {
    await this.post('edge', { origin: edgeOrigin }, signal);
  }
}

/** Keeps the workspace on the relay, tells the account service where it is,
 * and renews every cloud browser's window. Nothing here waits on a browser. */
export function keepCloudAccess(ports: {
  owner: Pick<RemoteConnection, 'connect' | 'status'>;
  authority: Pick<RemoteAccessAuthority, 'cloudSessions' | 'renewCloudDevices'>;
  client: Pick<CloudAccessClient, 'renew' | 'publish'>;
  intervalMs?: number;
  report?: (stage: 'connect' | 'publish' | 'renew') => void;
}) {
  const shutdown = new AbortController();
  let published: string | undefined, running: Promise<void> | undefined, timer: NodeJS.Timeout | undefined;
  const report = ports.report ?? (() => {});
  async function step() {
    const state = ports.owner.status();
    if (state.phase === 'disconnected' || state.phase === 'failed') {
      try { await ports.owner.connect({ allowEnrollment: true }); } catch { report('connect'); }
    }
    const current = ports.owner.status();
    if (current.phase === 'connected' && current.origin !== published) {
      try { await ports.client.publish(current.origin, shutdown.signal); published = current.origin; } catch { report('publish'); }
    }
    const sessions = await ports.authority.cloudSessions();
    for (let index = 0; index < sessions.length; index += BATCH) {
      shutdown.signal.throwIfAborted();
      let windows: Map<string, number | null>;
      // An unreachable account service only leaves the current windows in place.
      try { windows = await ports.client.renew(sessions.slice(index, index + BATCH), shutdown.signal); }
      catch { report('renew'); windows = new Map(); }
      await ports.authority.renewCloudDevices(windows);
    }
  }
  const run = () => shutdown.signal.aborted ? Promise.resolve() : running ??= step().catch(() => {}).finally(() => { running = undefined; });
  timer = setInterval(() => { void run(); }, ports.intervalMs ?? RENEW_MS);
  timer.unref?.();
  void run();
  return {
    run,
    async close() { shutdown.abort(); clearInterval(timer); await running; },
  };
}
