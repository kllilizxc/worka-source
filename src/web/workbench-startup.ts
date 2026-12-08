import { WORKBENCH_BOOTSTRAP_PATH, type WorkbenchBootstrap } from '../workbench-bootstrap';
import { WORKA_PROTOCOL_VERSION } from '../protocol';
import { parseContentIdentity } from '../content-identity';
import { parseWorkaSource } from '../worka-source-contract';
import { readBoundedJson } from '../resources/bounded-json';
import { sameContentIdentity, type SavedStartupContext } from './startup-context';
import type { StartupState } from './startup-state';

export class StartupError extends Error {
  constructor(readonly code: 'unavailable' | 'authorization' | 'identity' | 'version', message: string, readonly pairingRequired = false) { super(message); }
}
export type BootstrapFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
export async function readWorkbenchBootstrap(fetcher: BootstrapFetch = fetch, signal?: AbortSignal, timeoutMs = 8_000): Promise<WorkbenchBootstrap> {
  const request = new AbortController();
  const abort = () => request.abort(signal?.reason);
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      (async () => {
        const response = await fetcher(WORKBENCH_BOOTSTRAP_PATH, { credentials: 'same-origin', cache: 'no-store', redirect: 'error',
          headers: { Accept: 'application/json' }, signal: request.signal });
        request.signal.throwIfAborted();
        if (response.status === 401 || response.status === 403) throw new StartupError('authorization', '连接授权已失效，请重新连接这台电脑。', response.headers.get('x-worka-owner-gateway') === '1');
        if (!response.ok) throw new StartupError('unavailable', '暂时连接不上电脑，已保存的内容仍可查看。');
        const value = await readBoundedJson(response, 1024 * 1024);
        request.signal.throwIfAborted();
        return parseWorkbenchBootstrap(value);
      })(),
      new Promise<never>((_, reject) => { timer = setTimeout(() => { request.abort(); reject(new StartupError('unavailable', '连接暂时没有响应，已保存的内容仍可查看。')); }, timeoutMs); }),
    ]);
  } finally { clearTimeout(timer); signal?.removeEventListener('abort', abort); }
}

export function parseWorkbenchBootstrap(input: unknown): WorkbenchBootstrap {
  const value = input as Partial<WorkbenchBootstrap> | null;
  if (!value || value.version !== 1 || value.protocolVersion !== WORKA_PROTOCOL_VERSION) throw new StartupError('version', '页面与电脑版本暂不兼容，已保存的内容仍可查看。请更新后重新连接。');
  const boot = value.workbench;
  if (!boot || typeof boot.token !== 'string' || !boot.token || boot.token.length > 4096 || typeof boot.profileKey !== 'string'
    || !boot.profileKey || boot.profileKey.length > 256) throw new StartupError('unavailable', '电脑返回的连接信息不完整，请重试。');
  const source = value.source === undefined ? undefined : parseWorkaSource(value.source);
  const identity = value.contentIdentity === undefined ? undefined : parseContentIdentity(value.contentIdentity);
  if (value.source !== undefined && !source || value.contentIdentity !== undefined && (!identity || !source || source.id !== identity.sourceId)
    || boot.remoteOwner && !identity) throw new StartupError('identity', '电脑来源信息不一致，请重新连接。');
  const opening = value.opening && typeof value.opening === 'object'
    && typeof value.opening.desktopId === 'string' && value.opening.resources && value.opening.views
    ? value.opening : undefined;
  return { version: 1 as const, protocolVersion: value.protocolVersion, workbench: boot, source, contentIdentity: identity, themes: value.themes, ...(opening ? { opening } : {}) };
}

export interface StartupCoordinatorOptions {
  cached?: SavedStartupContext;
  load(signal: AbortSignal): Promise<WorkbenchBootstrap>;
  apply(bootstrap: WorkbenchBootstrap): void;
  state(value: StartupState): void;
  invalidate(): void;
}
/** One online identity check owns admission; stale metadata never authorizes a
 * call. Transient failure leaves the mounted tree and saved content intact. */
export function createStartupCoordinator(options: StartupCoordinatorOptions) {
  let expected = options.cached?.identity;
  let established = !!options.cached, stopped = false, blocked = false;
  let inFlight: Promise<void> | undefined;
  let controller: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let delay = 1_000;
  const refresh = (): Promise<void> => {
    if (stopped || blocked) return Promise.resolve();
    if (inFlight) return inFlight;
    clearTimeout(timer);
    const current = controller = new AbortController();
    inFlight = Promise.resolve().then(() => options.load(current.signal)).then(bootstrap => {
      if (stopped || current.signal.aborted) return;
      if (established && !sameContentIdentity(expected, bootstrap.contentIdentity)) throw new StartupError('identity', '这个地址对应的电脑或账号已改变，请重新打开当前桌面。');
      options.apply(bootstrap);
      expected = bootstrap.contentIdentity; established = true; delay = 1_000;
      options.state({ phase: 'online' });
    }).catch(error => {
      if (stopped || current.signal.aborted) return;
      const terminal = error instanceof StartupError && (error.code === 'authorization' || error.code === 'identity');
      const message = error instanceof StartupError ? error.message : '暂时连接不上电脑，已保存的内容仍可查看。';
      const failure = error instanceof StartupError && error.code !== 'unavailable' ? error.code : 'network';
      if (terminal) { blocked = true; options.invalidate(); options.state({ phase: 'blocked', message, pairingRequired: error.pairingRequired, failure }); }
      else {
        options.state({ phase: 'offline', message, failure });
        // An incompatible complete shell is still a usable reader. Updates or
        // an explicit retry can resolve it; don't poll a known protocol mismatch.
        if (!(error instanceof StartupError && error.code === 'version')) {
          timer = setTimeout(() => { void refresh(); }, delay);
          delay = Math.min(30_000, delay * 2);
        }
      }
    }).finally(() => { inFlight = undefined; });
    return inFlight;
  };
  return { refresh, stop() { stopped = true; clearTimeout(timer); controller?.abort(); } };
}
