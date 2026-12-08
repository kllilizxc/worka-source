import { currentSource, currentSourceKind } from './source-bootstrap';
import type { WorkaSourceKind } from '../worka-source-contract';
import { ui } from './ui-copy';
import { createWorkbenchClient, defaultWorkbenchClient, type WorkbenchClient, type WorkbenchTransport } from './api';
import type { DesktopRecord } from '../core/types';

export type BackendKind = WorkaSourceKind;
export type BackendStatus = 'online' | 'connecting' | 'offline' | 'auth-required';
/** Public metadata only. Authentication stays with the transport owner. */
export interface BackendConnection { id: string; name: string; kind: BackendKind; status: BackendStatus; error?: string; transport?: import('./direct-link').OwnerPeerStatus }
export interface ConnectedDesktopTarget { connectionId: string; desktopId: string }
export interface ConnectedDesktop extends DesktopRecord { connectionId: string }

/** The same small port can be supplied by a native shell, an independent remote
 * service or a cloud adapter. Connecting a local computer never requires cloud
 * login. A successful connect must reflect real completed authorization. */
export interface ConnectionGateway {
  /** Owner navigation keeps each backend at its own origin. The native shell
   * owns its authenticated WebView; no cross-origin iframe or proxy is needed. */
  readonly mode?: 'in-place' | 'owner-navigation';
  readonly initialDesktopId?: string;
  readVisibility?(signal?: AbortSignal): Promise<ConnectedDesktopTarget[] | undefined>;
  saveVisibility?(targets: ConnectedDesktopTarget[], signal?: AbortSignal): Promise<void>;
  desktops?(connectionId: string, signal?: AbortSignal): Promise<DesktopRecord[]>;
  createDesktop?(connectionId: string, input: { name: string }, signal?: AbortSignal): Promise<{ id: string }>;
  openDesktop?(target: ConnectedDesktopTarget, signal?: AbortSignal): Promise<void>;
  readonly currentConnectionId?: string;
  /** Explicit false means a standalone client with no pre-existing backend. */
  readonly hasCurrentBackend?: boolean;
  list(signal?: AbortSignal): Promise<BackendConnection[]>;
  transport?(connectionId: string, signal?: AbortSignal): Promise<WorkbenchTransport>;
  connect(kind: BackendKind, signal?: AbortSignal): Promise<string | ConnectedDesktopTarget>;
  /** A retained carrier restores transport without remounting its workspace. */
  reconnect(connectionId: string, signal?: AbortSignal): Promise<void | 'retained'>;
  authorize(connectionId: string, signal?: AbortSignal): Promise<void>;
  /** Metadata/status changes only; inactive desktops do not subscribe to content. */
  subscribe?(listener: () => void): () => void;
}
declare global { interface Window { workaConnections?: ConnectionGateway } }
export const connectedDesktopKey = (target: ConnectedDesktopTarget) => JSON.stringify([target.connectionId, target.desktopId]);
export const connectionProfileKey = (client: WorkbenchClient) => client.transport.connectionId === 'local'
  ? client.transport.profileKey : JSON.stringify([client.transport.connectionId, client.transport.profileKey]);

/** Validate a native carrier boundary, not just the Worka HTTP endpoint. An
 * adapter must host DSH below its own same-origin namespace and resolve its
 * relative RPC/stream/upload/bundle URLs there. No third-party cookie fallback. */
export function validateConnectionTransport(id: string, transport: WorkbenchTransport, origin: string) {
  if (transport.connectionId !== id || !transport.profileKey) throw new Error(ui("连接身份不匹配，请重新连接"));
  const native = new URL(transport.nativeUrl, origin);
  if (native.origin !== new URL(origin).origin || native.username || native.password) throw new Error(ui("此连接尚未提供安全的原生对话通道"));
  if (id !== 'local' && native.searchParams.get('workaConnection') !== id) throw new Error(ui("原生对话通道缺少连接身份"));
  return transport;
}

/** Lifetime cache holds only immutable carriers and directory metadata. Each
 * foreground App owns/disposes its resource cache separately. */
export class ConnectionDirectory {
  private clients = new Map<string, Promise<WorkbenchClient>>();
  private desks = new Map<string, ConnectedDesktop[]>();
  constructor(readonly gateway?: ConnectionGateway, readonly origin = typeof location === 'undefined' ? 'http://localhost' : location.origin) {
    if (!gateway || gateway.hasCurrentBackend !== false && (!gateway.currentConnectionId || gateway.currentConnectionId === defaultWorkbenchClient.transport.connectionId)) {
      this.clients.set(defaultWorkbenchClient.transport.connectionId, Promise.resolve(defaultWorkbenchClient));
    }
  }
  async list(signal?: AbortSignal): Promise<BackendConnection[]> {
    if (!this.gateway) { const source = currentSource(); return [{ id: source?.id ?? defaultWorkbenchClient.transport.connectionId, name: source?.name ?? (typeof window !== 'undefined' && window.__WORKBENCH__?.remoteOwner ? ui("我的电脑") : ui("本机")), kind: currentSourceKind(), status: 'online' }]; }
    const values = await this.gateway.list(signal ?? AbortSignal.timeout(15_000));
    const ids = new Set<string>();
    for (const value of values) {
      if (!/^[A-Za-z0-9._-]{1,128}$/.test(value.id) || ids.has(value.id) || !['local', 'cloud', 'remote'].includes(value.kind) || !['online', 'connecting', 'offline', 'auth-required'].includes(value.status)) throw new Error(ui("连接列表无效，请重试"));
      ids.add(value.id);
    }
    return values.map(value => ({ ...value }));
  }
  client(id: string, signal?: AbortSignal): Promise<WorkbenchClient> {
    let found = this.clients.get(id);
    if (!found) {
      if (!this.gateway?.transport) return Promise.reject(new Error(ui("请先在所属连接中打开这个桌面")));
      found = this.gateway.transport(id, signal ?? AbortSignal.timeout(15_000)).then(transport => createWorkbenchClient(validateConnectionTransport(id, transport, this.origin)));
      this.clients.set(id, found);
      void found.catch(() => { if (this.clients.get(id) === found) this.clients.delete(id); });
    }
    return found;
  }
  async desktops(id: string, signal?: AbortSignal) {
    const rows = this.gateway?.mode === 'owner-navigation' && this.gateway.desktops
      ? await this.gateway.desktops(id, signal ?? AbortSignal.timeout(15_000))
      : await (await this.client(id, signal)).rpc('desktop.list', {}, { signal: signal ?? AbortSignal.timeout(15_000) });
    const result = rows.map(row => ({ ...row, connectionId: id }));
    this.desks.set(id, result);
    return result;
  }
  rememberedDesktops(id: string) { return this.desks.get(id) ?? []; }
  /** Called only after the gateway completes reauthorization; old clients remain
   * valid objects for captured in-flight operations and are never retargeted. */
  forgetCarrier(id: string) {
    const previous = this.clients.get(id);
    this.clients.delete(id);
    if (previous) void previous.then(client => client.disconnectResourceChannel(), () => {});
  }
}

const VISIBILITY_KEY = 'worka:desktop-visibility:v1';
export function readDesktopVisibility(storage: Pick<Storage, 'getItem'>): ConnectedDesktopTarget[] | undefined {
  try {
    const raw = storage.getItem(VISIBILITY_KEY); if (raw === null) return undefined;
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed) || !parsed.every(v => v && typeof v.connectionId === 'string' && typeof v.desktopId === 'string')) return undefined;
    return parsed.map(v => ({ connectionId: v.connectionId, desktopId: v.desktopId }));
  } catch { return undefined; }
}
export function saveDesktopVisibility(storage: Pick<Storage, 'setItem'>, targets: readonly ConnectedDesktopTarget[]) {
  const unique = new Map(targets.map(target => [connectedDesktopKey(target), target]));
  storage.setItem(VISIBILITY_KEY, JSON.stringify([...unique.values()].map(({ connectionId, desktopId }) => ({ connectionId, desktopId }))));
}
